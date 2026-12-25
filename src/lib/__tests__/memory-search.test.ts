import { afterEach, describe, expect, it, vi } from 'vitest'
import contractFile from '../../../contracts/memory.json'
import { chat, deployment, turns } from './deployment'
import worker from '../../index'
import { ADMIN_KEY, MEMORY_KEY, fakeContext, type FakeEnvOptions } from './fake-env'

type Schema = { type?: string | string[]; const?: unknown; enum?: unknown[]; items?: Schema; oneOf?: Schema[]; properties?: Record<string, Schema>; required?: string[] }

const contract = contractFile as unknown as Record<'search' | 'save' | 'error', Schema>

/** Where a value differs from its schema. A field that the schema does not have is a difference too. */
function differences(value: unknown, schema: Schema, at = 'reply'): string[] {
  if (schema.oneOf) {
    const { from } = value as { from: string }
    const one = schema.oneOf.find((s) => s.properties!.from.const === from)
    return one ? differences(value, one, at) : [`${at}.from is ${from}`]
  }
  if ('const' in schema) return value === schema.const ? [] : [`${at} is not ${schema.const}`]
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value
  if (![schema.type].flat().includes(type)) return [`${at} is ${type}`]
  if (schema.enum && !schema.enum.includes(value)) return [`${at} is ${value}`]
  if (type === 'array') return (value as unknown[]).flatMap((item, i) => differences(item, schema.items!, `${at}[${i}]`))
  if (type !== 'object') return []
  const fields = value as Record<string, unknown>
  return [
    ...schema.required!.filter((name) => !(name in fields)).map((name) => `${at}.${name} is missing`),
    ...Object.entries(fields).flatMap(([name, field]) =>
      schema.properties![name] ? differences(field, schema.properties![name], `${at}.${name}`) : [`${at}.${name} is new`]
    ),
  ]
}

const NOTEBOOK = `INSERT INTO notebooks (id, workspace_id, title, type, instructions, created_at, updated_at) VALUES ('nb', 'ws', 'N', 'dev_docs', '', '', '')`
const SOURCE = `INSERT INTO sources (id, workspace_id, notebook_id, title, type, r2_object_key, content_hash, status, created_at) VALUES ('s', 'ws', 'nb', 'S', 'txt', 'k', '', 'indexed', '')`
const CHUNK = `INSERT INTO chunks (id, workspace_id, notebook_id, source_id, content, chunk_hash, char_start, char_end, created_at) VALUES ('c1', 'ws', 'nb', 's', 'Giraffe notes', '', 0, 1, '')`
const vector = { id: 'c1', score: 0.8, metadata: { id: 'c1', title: 'Zoo', text_preview: 'Giraffe notes', create_time: 0, notebook_id: 'nb' } }

/** Something about giraffes in every store. */
async function filled(options: FakeEnvOptions = {}) {
  const app = deployment({ vectors: [vector], ...options })
  await app.upload([chat('zoo', [['What do giraffe families eat?', 'Leaves of the acacia.']])])
  for (const sql of [NOTEBOOK, SOURCE, CHUNK]) app.all(sql)
  await app.call('/api/memories', { text: 'The giraffe is the mascot.', key: 'mascot' }, MEMORY_KEY)
  const search = (query: string) => app.call(`/api/memories/search?${query}`)
  return { ...app, search }
}

function start() {
  const app = deployment()
  const save = async (body: object) => (await app.call('/api/memories', body, MEMORY_KEY)).body.ref as string
  const texts = async (query: string) => (await app.call(`/api/memories/search?in=memory&${query}`)).body.results.map((r: { text: string }) => r.text)
  return { ...app, save, texts }
}

const silence = () => vi.spyOn(console, 'error').mockImplementation(() => undefined)
afterEach(() => void vi.restoreAllMocks())

describe('searching everything', () => {
  it('finds a memory, a conversation and a notebook passage, and says where each is from', async () => {
    const { search } = await filled()
    const { status, body } = await search('q=giraffe')
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, count: 3, searched: { memory: 'ok', history: 'ok', notebooks: 'ok' }, incomplete: false })
    expect(body.results).toMatchObject([
      { from: 'memory', ref: expect.stringMatching(/^memory:/), text: 'The giraffe is the mascot.', key: 'mascot', written_by: 'memory', more: false },
      { from: 'history', ref: 'conversation:zoo@0', url: 'https://example.test/#/conversation/zoo/0', date: '2026-01-01T00:00:00.000Z' },
      { from: 'notebooks', ref: 'notebook:c1', title: 'Zoo', text: 'Giraffe notes', date: null },
    ])
  })

  it('searches only the stores that were asked for', async () => {
    const { search } = await filled()
    const { body } = await search('q=giraffe&in=notebooks,memory')
    expect(body.searched).toEqual({ memory: 'ok', history: 'skipped', notebooks: 'ok' })
    expect(body.results.map((r: { from: string }) => r.from).sort()).toEqual(['memory', 'notebooks'])
  })

  it('says that nothing matched only when every store was searched', async () => {
    const { search } = await filled({ vectors: [{ ...vector, score: 0.2 }] })
    const { body } = await search('q=submarine')
    expect(body).toEqual({ ok: true, count: 0, results: [], searched: { memory: 'ok', history: 'ok', notebooks: 'ok' }, incomplete: false, missing_words: ['submarine'] })
  })

  it('names the store that failed and returns the results of the others', async () => {
    const log = silence()
    const { search, settings } = await filled()
    settings.vectorizeDown = true
    const { status, body } = await search('q=giraffe')
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, count: 1, searched: { memory: 'ok', history: 'failed', notebooks: 'failed' }, incomplete: true })
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('is an error when no store could be searched, never an empty result', async () => {
    silence()
    const { search, settings, all } = await filled()
    settings.vectorizeDown = true
    all('DROP TABLE memories_fts')
    const { status, body } = await search('q=giraffe')
    expect(status).toBe(502)
    expect(body).toEqual({ error: expect.stringContaining('did not run'), code: 'search_failed' })
  })

  it('says so when notebook content is stored but Vectorize does not know it', async () => {
    const { search } = await filled({ vectors: [] })
    const { body } = await search('q=giraffe')
    expect(body).toMatchObject({ incomplete: true, note: expect.stringContaining('not searchable yet'), count: 2 })
  })

  it('leaves out deleted notebooks', async () => {
    const { search, call } = await filled()
    await call('/api/v2/workspaces/ws/notebooks/nb', {}, ADMIN_KEY, 'DELETE')
    expect((await search('q=giraffe&in=notebooks')).body).toMatchObject({ count: 0, searched: { notebooks: 'ok' }, incomplete: false })
  })

  it('searches a store once, and in the same order, however the stores are named', async () => {
    const { search } = await filled()
    const { body } = await search('q=giraffe&in=notebooks,memory,memory,notebooks')
    expect(body.results.map((r: { from: string }) => r.from)).toEqual(['memory', 'notebooks'])
  })

  it('cuts long passages, says that there is more, and returns at most 20 results', async () => {
    const { search, call, upload, kv } = await filled()
    expect((await search('q=giraffe&in=notebooks')).body.results[0].more).toBe(false)
    kv.set('conv:c1', JSON.stringify({ id: 'c1', title: 'Zoo', text: 'giraffe '.repeat(200), create_time: 1e300 }))
    await upload([chat('long', [['giraffe '.repeat(180), 'Yes.']])])
    const { results } = (await search('q=giraffe')).body
    expect((await search('q=giraffe&in=notebooks')).body.results[0].more).toBe(true)
    for (const { from, text, more } of results.filter((r: { from: string }) => r.from !== 'memory')) expect([from, text.length <= 500, more]).toEqual([from, true, true])
    expect(results.at(-1)).toMatchObject({ from: 'history' })
    expect(results.find((r: { from: string }) => r.from === 'notebooks').date).toBeNull()
    for (let n = 0; n < 25; n++) await call('/api/memories', { text: `Giraffe ${n}` }, n % 2 ? MEMORY_KEY : ADMIN_KEY)
    expect((await search('q=giraffe&limit=1000')).body.count).toBe(20)
  })

  it('passes on that the search of conversations is incomplete', async () => {
    const { search, upload } = await filled()
    await upload([chat('giant', turns(700))])
    expect((await search('q=answer&in=history')).body).toMatchObject({ searched: { history: 'ok' }, incomplete: true })
  })

  it('returns at most `limit` results over all stores', async () => {
    const { search } = await filled()
    expect((await search('q=giraffe&limit=2')).body.results.map((r: { from: string }) => r.from)).toEqual(['memory', 'history'])
  })

  it.each(['limit=0', 'query=x', 'limit=1.5', 'limit=x', 'limit=0x5', 'limit=1e1', 'q=x&in=', 'q=x&in=memory,files', 'in=history', 'q=x&namespace=A', `q=${'x'.repeat(1_001)}`])('refuses %.30s', async (query) => {
    const { call } = deployment()
    const { status, body } = await call(`/api/memories/search?${query}`)
    expect([status, body.code]).toEqual([400, 'invalid_input'])
  })
})

describe('searching memories', () => {
  it('finds an entry right after it was saved, by text and by title, without accents', async () => {
    const { save, texts } = start()
    await save({ text: 'Lunch is at the Café Zürich', title: 'Mittagessen' })
    for (const query of ['cafe', 'ZURICH', 'mittagessen']) expect(await texts(`q=${query}`)).toEqual(['Lunch is at the Café Zürich'])
  })

  it('finds only the newest version of an entry, and nothing after it is deleted', async () => {
    const { save, texts, call } = start()
    await save({ text: 'Deploy with otter', key: 'deploy' })
    const ref = await save({ text: 'Deploy with zebra', key: 'deploy' })
    expect(await texts('q=deploy')).toEqual(['Deploy with zebra'])
    expect(await texts('q=otter')).toEqual([])
    await call(`/api/memories/${ref}`, {}, ADMIN_KEY, 'DELETE')
    expect(await texts('q=deploy')).toEqual([])
  })

  it('treats every query as text, not as search syntax', async () => {
    const { save, texts } = start()
    await save({ text: 'See deploy-process in C++' })
    for (const query of ['deploy-process', '"deploy', 'deploy*', 'text:deploy', 'NEAR(deploy', "deploy' --"]) {
      expect(await texts(`q=${encodeURIComponent(query)}`), query).toEqual(['See deploy-process in C++'])
    }
    expect(await texts(`q=${encodeURIComponent('?!')}`)).toEqual([])
  })

  it('finds an entry by one of two words, also when there are few entries', async () => {
    const { save, texts, call } = start()
    await save({ text: 'The otter is the mascot' })
    expect((await call('/api/memories/search?in=memory&q=otter+habitat')).body.results[0].weak).toBe(false)
    expect(await texts('q=otter+habitat')).toEqual(['The otter is the mascot'])
    expect(await texts('q=habitat+of+polar+bears+and+one+otter')).toEqual(['The otter is the mascot'])
  })

  it.each([[4, 0], [17, 0], [8, 20], [6, 60], [15, 300]])('keeps finding %i entries about a subject among %i others when another word is missing', async (about, others) => {
    const { all, call } = start()
    const add = (n: number, text: string) =>
      all(`INSERT INTO memories (id, namespace, kind, text, text_hash, written_by, written_by_key, via, written_at) VALUES (?, 'default', 'fact', ?, ?, 'w', 'w', 'api', 1)`, `m${n}`, text, `${n}`)
    for (let n = 0; n < about + others; n++) add(n, n < about ? `Deploy step ${n} needs approval` : `Something else ${n}`)
    expect((await call('/api/memories/search?in=memory&limit=20&q=deploy+rollback')).body.count).toBe(about)
    // The same if the other word is only in a namespace that is not searched.
    all(`INSERT INTO memories (id, namespace, kind, text, text_hash, written_by, written_by_key, via, written_at) VALUES ('x', 'other', 'fact', 'rollback', 'x', 'w', 'w', 'api', 1)`)
    expect((await call('/api/memories/search?in=memory&limit=20&namespace=default&q=deploy+rollback')).body.count).toBe(about)
  })

  it('puts a fact before a log that matches as well, and then the newest first', async () => {
    const { save, call } = start()
    for (const [title, kind] of [['a', 'fact'], ['b', 'fact'], ['c', 'log']]) await save({ title, kind, text: 'red panda' })
    const { results } = (await call('/api/memories/search?in=memory&q=panda')).body
    expect(results.map((r: { title: string }) => r.title)).toEqual(['b', 'a', 'c'])
    expect((await call('/api/memories/search?in=memory&q=panda&limit=1')).body.results[0].title).toBe('b')
  })

  it('does not let short weak matches push out a strong one in a long text', async () => {
    const { save, call } = start()
    await save({ kind: 'log', title: 'long', text: `quokka ${'filler '.repeat(5_000)}` })
    for (let n = 0; n < 5; n++) await save({ title: 'short', text: `deploy deploy ${n}` })
    for (let n = 0; n < 40; n++) await save({ text: `Something else ${n}` })
    const [first] = (await call('/api/memories/search?in=memory&limit=1&q=quokka+deploy+zebra')).body.results
    expect([first.title, first.weak]).toEqual(['long', false])
  })

  it('marks entries that share only common words with the query as weak, and puts them last', async () => {
    const { save, call, all } = start()
    await save({ text: 'Quokkas sleep by day' })
    for (let n = 0; n < 20; n++) await save({ text: `What do we do about item ${n}` })
    const search = async () => (await call('/api/memories/search?in=memory&limit=20&q=what+do+quokkas+do')).body.results.map((r: { text: string; weak: boolean }) => [r.text.slice(0, 7), r.weak])
    const expected = [['Quokkas', false], ...Array(19).fill(['What do', true])]
    expect(await search()).toEqual(expected)
    // Versions that were replaced do not make a word look rare.
    all(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO memories (id, namespace, kind, text, text_hash, written_by, written_by_key, via, written_at, retired_at, retired_why, retired_by, retired_by_key) SELECT 'r' || i, 'default', 'fact', 'old', i, 'w', 'w', 'api', 1, 2, 'deleted', 'w', 'w' FROM n`)
    expect(await search()).toEqual(expected)
  })

  it.each([1, 5, 13, 30])('puts the right conversation above %i memories that share only "the" with a question', async (n) => {
    const { save, call, upload } = start()
    await upload([chat('wifi', [['What is the wifi password?', 'It is on the router.']])])
    for (let i = 0; i < n; i++) await save({ text: `The build step ${i} uses the cache` })
    const { results, missing_words } = (await call('/api/memories/search?limit=4&q=what+is+the+wifi+password')).body
    expect(results[0].from).toBe('history')
    expect(results.slice(1).every((r: { weak: boolean }) => r.weak)).toBe(true)
    expect(results.length).toBe(Math.min(n + 1, 4))
    expect(missing_words).toEqual(['what', 'is', 'wifi', 'password'])
  })

  it('searches one namespace, or all', async () => {
    const { save, texts } = start()
    await save({ text: 'red panda', namespace: 'a' })
    await save({ text: 'red fox', namespace: 'b' })
    expect(await texts('q=red&namespace=b')).toEqual(['red fox'])
    expect((await texts('q=red')).sort()).toEqual(['red fox', 'red panda'])
  })

  it('leaves out the entries of MindSpring itself, unless they are asked for', async () => {
    const { save, texts, all } = start()
    await save({ text: 'red panda' })
    await save({ text: 'red canary', namespace: 'x' })
    all(`UPDATE memories SET namespace = 'mindspring' WHERE namespace = 'x'`)
    expect(await texts('q=red')).toEqual(['red panda'])
    expect(await texts('')).toEqual(['red panda'])
    expect(await texts('q=red&namespace=mindspring')).toEqual(['red canary'])
  })

  it('returns the part of a long text that matched', async () => {
    const { save, call } = start()
    await save({ kind: 'log', text: 'filler word '.repeat(500) + 'the needle is here ' + 'more filler '.repeat(500) })
    const [result] = (await call('/api/memories/search?q=needle&in=memory')).body.results
    expect(result).toMatchObject({ more: true, text: expect.stringContaining('the needle is here') })
    expect(result.text.length).toBeLessThanOrEqual(1_000)
  })

  it('shows the match also behind a very long word', async () => {
    const { save, call } = start()
    await save({ kind: 'log', text: 'x'.repeat(1_500) + ' needle ' + 'more '.repeat(20) })
    const [{ text }] = (await call('/api/memories/search?q=needle&in=memory')).body.results
    expect([text.includes('needle'), text.length <= 1_000, text.includes('\x01')]).toEqual([true, true, false])
  })

  it('puts the best match first, and not the newest', async () => {
    const { save, texts } = start()
    await save({ text: 'otter otter otter' })
    await save({ text: 'A long story about many other animals, in which one otter appears once' })
    expect((await texts('q=otter'))[0]).toBe('otter otter otter')
  })

  it('names the words that no memory has, in the namespace that is searched', async () => {
    const { save, call } = start()
    await save({ text: 'Deploy needs Ana', namespace: 'mine' })
    await save({ text: 'Rollback needs Ben', namespace: 'other' })
    const search = async (query: string) => {
      const { count, missing_words, note } = (await call(`/api/memories/search?in=memory&q=${query}`)).body
      return [count, missing_words, note]
    }
    expect(await search('deploy+rollback+zebra&namespace=mine')).toEqual([1, ['rollback', 'zebra'], undefined])
    expect(await search('deploy+rollback')).toEqual([2, [], undefined])
    expect(await search('zebra')).toEqual([0, ['zebra'], undefined])
    expect(await search('%3F!')).toEqual([0, [], expect.stringContaining('no words')])
    const many = Array.from({ length: 64 }, (_, n) => `w${n}`).join('+')
    expect(await search(`${many}+deploy`)).toEqual([0, expect.any(Array), expect.stringContaining('first 64')])
  })

  it('lists the newest memories without a query', async () => {
    const { save, call } = start()
    for (const text of ['one', 'two', 'three']) await save({ text })
    const { body } = await call('/api/memories/search?limit=2')
    expect(body).toMatchObject({ count: 2, results: [{ text: 'three' }, { text: 'two' }], searched: { memory: 'ok', history: 'skipped', notebooks: 'skipped' } })
  })
})

describe('contracts/memory.json', () => {
  it('describes the replies', async () => {
    silence()
    const { search, call, settings, all } = await filled()
    const save = async (body: object) => (await call('/api/memories', body, MEMORY_KEY)).body
    const replies: Array<[string, unknown, Schema]> = [
      ['found', (await search('q=giraffe')).body, contract.search],
      ['nothing found', (await search('q=submarine&in=memory')).body, contract.search],
      ['newest', (await search('')).body, contract.search],
      ['created', await save({ text: 'New', key: 'k' }), contract.save],
      ['unchanged', await save({ text: 'New', key: 'k' }), contract.save],
      ['replaced', await save({ text: 'Newer', key: 'k' }), contract.save],
      ['refused', await save({}), contract.error],
      ['contains the key', await save({ text: MEMORY_KEY }), contract.error],
      ['not found', (await call('/api/memories/x')).body, contract.error],
    ]
    settings.vectors = []
    settings.vectorizeDown = true
    replies.push(['one store failed', (await search('q=giraffe')).body, contract.search])
    all('DROP TABLE memories_fts')
    replies.push(['all failed', (await search('q=giraffe')).body, contract.error])
    const { env } = deployment()
    env.MEMORY_READS = { limit: async () => ({ success: false }) }
    replies.push(['too many calls', await (await worker.fetch(new Request('https://example.test/api/memories', { headers: { 'X-API-Key': MEMORY_KEY } }), env, fakeContext)).json(), contract.error])
    for (const [name, reply, schema] of replies) expect(differences(reply, schema), name).toEqual([])
  })

  it('is compared strictly', () => {
    const reply = { ok: true, count: 0, results: [], searched: { memory: 'ok', history: 'ok', notebooks: 'ok' }, incomplete: false, missing_words: [] }
    expect(differences({ ...reply, results: {} }, contract.search)).toEqual(['reply.results is object'])
    expect(differences({ ...reply, total: 1 }, contract.search)).toEqual(['reply.total is new'])
    expect(differences({ ...reply, count: undefined }, contract.search)).toEqual(['reply.count is undefined'])
    const item = { ref: 'r', from: 'memory', title: '', text: '', date: null, more: false, key: null, kind: 'fact', written_by: 'w', weak: false }
    expect(differences({ ...reply, results: [item] }, contract.search)).toEqual(['reply.results[0].namespace is missing'])
    const { incomplete: _, ...renamed } = reply
    expect(differences(renamed, contract.search)).toEqual(['reply.incomplete is missing'])
  })
})
