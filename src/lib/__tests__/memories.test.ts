import { afterEach, describe, expect, it, vi } from 'vitest'
import { deployment } from './deployment'
import { ADMIN_KEY, INGEST_KEY, MEMORY_KEY, READ_KEY, backgroundWork } from './fake-env'

function start() {
  const app = deployment()
  const save = (body: unknown, key = MEMORY_KEY) => app.call('/api/memories', body, key)
  const list = async (query = '') => (await app.call(`/api/memories${query}`)).body
  const remove = (ref: string, key = ADMIN_KEY) => app.call(`/api/memories/${ref}`, {}, key, 'DELETE')
  /** Active memories in the keyword index that have this word. */
  const indexed = (word: string) =>
    app.all('SELECT m.text FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH ?', word).map((row) => row.text)
  const checkIndex = () => app.all(`INSERT INTO memories_fts(memories_fts, rank) VALUES ('integrity-check', 1)`)
  return { ...app, save, list, remove, indexed, checkIndex }
}

afterEach(() => void vi.restoreAllMocks())

describe('saving a memory', () => {
  it('stores who wrote it and when, and finds it at once', async () => {
    const { save, list, call, indexed } = start()
    const { status, body } = await save({ text: 'Deploys need approval.', title: 'Deploys', origin: 'session 12' })
    expect(status).toBe(201)
    expect(body).toEqual({ ok: true, ref: expect.stringMatching(/^memory:[0-9a-f]{32}$/), status: 'created', replaced: null, searchable: { keyword: true, meaning: false } })
    const memory = {
      ref: body.ref, namespace: 'default', key: null, kind: 'fact', title: 'Deploys', text: 'Deploys need approval.', more: false,
      origin: 'session 12', written_by: 'memory', via: 'api', written_at: expect.any(String), retired: null,
    }
    expect(Math.abs(Date.now() - Date.parse((await list()).results[0].written_at))).toBeLessThan(60_000)
    expect(await list()).toEqual({ ok: true, count: 1, results: [memory], next_cursor: null })
    expect((await call(`/api/memories/${body.ref}`)).body).toEqual({ ok: true, memory })
    expect(indexed('approval')).toEqual(['Deploys need approval.'])
  })

  it('replaces the entry with the same key, and keeps the old one as retired', async () => {
    const { save, list, indexed, checkIndex, all } = start()
    const first = (await save({ text: 'Deploy on Mondays', key: 'deploy' }, INGEST_KEY)).body
    const second = await save({ text: 'Deploy on Fridays', key: ' deploy ' })
    expect(second.status).toBe(200)
    expect(second.body).toMatchObject({ status: 'replaced', replaced: { ref: first.ref, written_by: 'ingest' } })
    expect((await list()).results.map((m: { text: string }) => m.text)).toEqual(['Deploy on Fridays'])
    expect((await list('?retired=true')).results).toMatchObject([
      { ref: first.ref, text: 'Deploy on Mondays', retired: { why: 'replaced', by: 'memory', replaced_by: second.body.ref } },
    ])
    expect([indexed('mondays'), indexed('fridays')]).toEqual([[], ['Deploy on Fridays']])
    checkIndex()
    all(`INSERT INTO memories_fts(memories_fts) VALUES ('rebuild')`)
    expect([indexed('mondays'), indexed('fridays')]).toEqual([[], ['Deploy on Fridays']])
  })

  it.each([
    ['a key', { text: 'The same', key: 'k' }],
    ['no key', { text: 'The same' }],
  ])('writes nothing when the same is saved again with %s', async (_name, body) => {
    const { save, db } = start()
    const first = await save(body)
    const writes = db.calls.writes
    const again = await save(body, INGEST_KEY)
    expect(again).toEqual({ status: 200, body: { ...first.body, status: 'unchanged' } })
    expect(db.calls.writes).toBe(writes)
  })

  it('keeps entries apart by namespace, by key, and by title', async () => {
    const { save, list } = start()
    for (const body of [{}, { namespace: 'other' }, { key: 'a' }, { key: 'b' }, { title: 'Other' }, { kind: 'log' }]) {
      expect((await save({ text: 'The same', ...body })).body.status).toBe('created')
    }
    expect((await list()).count).toBe(6)
    expect((await list('?namespace=other')).count).toBe(1)
  })

  it('leaves one active entry when several writers save at once', async () => {
    const { save, list } = start()
    const saved = await Promise.all([1, 2, 3, 4, 5].map((n) => save({ text: `Version ${n}`, key: 'same' })))
    expect(saved.map(({ body }) => body.status).sort()).toEqual(['created', 'replaced', 'replaced', 'replaced', 'replaced'])
    const last = saved.find(({ body }) => !saved.some((other) => other.body.replaced?.ref === body.ref))!.body
    expect((await list()).results).toMatchObject([{ ref: last.ref, text: `Version ${saved.findIndex(({ body }) => body === last) + 1}` }])
    expect((await list()).count).toBe(1)
    expect((await list('?retired=true')).count).toBe(4)
  })

  it('keeps the old entry when the new one cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { save, list, db } = start()
    await save({ text: 'Old', key: 'k' })
    db.calls.failBatch = 1
    expect((await save({ text: 'New', key: 'k' })).status).toBe(500)
    expect((await list()).results).toMatchObject([{ text: 'Old', retired: null }])
  })

  it.each([
    [undefined, 'Send a JSON object'],
    [[], 'Send a JSON object'],
    [{}, '`text` is required'],
    [{ text: ' \n ' }, '`text` is required'],
    [{ text: 5 }, '`text` is required'],
    [{ text: 'x'.repeat(1_412) }, '`text` has 1,412 characters. A fact holds at most 1,000'],
    [{ text: 'x'.repeat(200_001), kind: 'log' }, 'at most 200,000'],
    [{ text: 'x', kind: 'note' }, '`kind` has to be one of: fact, log, document'],
    [{ text: 'x', namespace: 'My Project' }, '`namespace` needs'],
    [{ text: 'x', namespace: null }, '`namespace` needs'],
    [{ text: 'x', namespace: 'mindspring' }, 'reserved'],
    [{ text: 'x', key: ' ' }, '`key` is empty'],
    [{ text: 'x', key: 7 }, '`key` has to be text'],
    [{ text: 'x', key: 'k'.repeat(121) }, '`key` has 121 characters'],
    [{ text: 'x', title: 't'.repeat(201) }, '`title` has 201 characters'],
    [{ text: 'x', origin: 'o'.repeat(301) }, '`origin` has 301 characters'],
    [{ text: 'x', kye: 'deploy' }, 'There is no field `kye`'],
    [{ text: 'x\0y' }, 'NUL'],
  ])('refuses %j', async (body, message) => {
    const { save, list } = start()
    const reply = await save(body ?? 'text')
    expect(reply.status).toBe(400)
    expect(reply.body).toEqual({ error: expect.stringContaining(message), code: 'invalid_input' })
    expect((await list()).count).toBe(0)
  })

  it('refuses text that contains the key of the request', async () => {
    const { save, list } = start()
    for (const field of ['text', 'title', 'key', 'origin']) {
      const reply = await save({ text: 'x', [field]: `Use ${MEMORY_KEY} to log in` })
      expect(reply).toMatchObject({ status: 400, body: { code: 'contains_key' } })
      expect(JSON.stringify(reply.body)).not.toContain(MEMORY_KEY)
    }
    expect((await list()).count).toBe(0)
  })
})

describe('listing memories', () => {
  it('goes through every page, newest first, and cuts long texts', async () => {
    const { save, list, call } = start()
    for (let n = 1; n <= 5; n++) await save({ text: `Entry ${n} ` + 'é'.repeat(n === 5 ? 1_500 : 0), kind: 'document' })
    const texts: string[] = []
    let cursor: string | null = ''
    for (let pages = 0; cursor !== null && pages < 5; pages++) {
      const page: { results: Array<{ text: string }>; next_cursor: string | null } = await list(`?limit=2${cursor && `&cursor=${cursor}`}`)
      texts.push(...page.results.map((m) => m.text.slice(0, 7)))
      cursor = page.next_cursor
    }
    expect(texts).toEqual(['Entry 5', 'Entry 4', 'Entry 3', 'Entry 2', 'Entry 1'])
    const [longest] = (await list('?limit=1')).results
    expect([longest.text.length, longest.more]).toEqual([1_000, true])
    expect((await call(`/api/memories/${longest.ref}`)).body.memory).toMatchObject({ text: expect.stringMatching(/^.{1508}$/), more: false })
  })

  it('goes through entries of the same moment, and returns at most 100', async () => {
    const { list, all } = start()
    for (let n = 1; n <= 105; n++) {
      all(`INSERT INTO memories (id, namespace, kind, text, text_hash, written_by, written_by_key, via, written_at) VALUES (?, 'default', 'fact', ?, ?, 'w', 'w', 'api', 1700000000.123)`, `m${n}`, `Entry ${n}`, `${n}`)
    }
    const first = await list('?limit=1000')
    const second = await list(`?cursor=${first.next_cursor}`)
    expect([first.count, second.count, second.next_cursor]).toEqual([100, 5, null])
    expect(new Set([...first.results, ...second.results].map((m) => m.ref)).size).toBe(105)
  })

  it('filters by writer and time', async () => {
    const { save, list, all } = start()
    await save({ text: 'One' })
    await save({ text: 'Two' }, INGEST_KEY)
    all(`UPDATE memories SET written_at = 1000 WHERE written_by = 'memory'`)
    expect((await list('?written_by=ingest')).results).toMatchObject([{ text: 'Two' }])
    expect((await list('?since=2026-01-01')).results).toMatchObject([{ text: 'Two' }])
    expect((await list('?since=2026-01-01T10:00:00%2B02:00')).count).toBe(1)
    expect((await list('?written_by=nobody')).results).toEqual([])
  })

  it('orders by time and not by when a row was added, also over pages', async () => {
    const { list, all } = start()
    for (const time of [300, 100, 400, 200]) {
      all(`INSERT INTO memories (id, namespace, kind, text, text_hash, written_by, written_by_key, via, written_at) VALUES (?, 'default', 'fact', ?, ?, 'w', 'w', 'api', ?)`, `m${time}`, `${time}`, `${time}`, time)
    }
    const seen: string[] = []
    for (let cursor: string | null = ''; cursor !== null; ) {
      const page: { results: { text: string }[]; next_cursor: string | null } = await list(`?limit=1${cursor && `&cursor=${cursor}`}`)
      seen.push(...page.results.map((m) => m.text))
      cursor = page.next_cursor
    }
    expect(seen).toEqual(['400', '300', '200', '100'])
  })

  it.each([
    ['', 'newest'],
    ['namespace=default', 'newest_in'],
    ['written_by=memory', 'newest_by'],
    ['since=2026-01-01', 'newest'],
    ['since=2026-01-01&namespace=default', 'newest_in'],
    ['since=2026-01-01&written_by=memory', 'newest_by'],
    ['retired=true', 'past'],
    ['namespace=default&retired=true', 'past_in'],
  ])('does not go through the whole table for "%s"', async (query, index) => {
    const { list, db, all } = start()
    const sql: string[] = []
    const prepare = db.prepare
    db.prepare = (text: string) => (sql.push(text), prepare(text))
    await list(`?${query}`)
    const text = sql.at(-1)!
    const plan = all(`EXPLAIN QUERY PLAN ${text}`, ...text.match(/\?/g)!.map(() => 1)).map((row) => row.detail).join('; ')
    expect(plan).toContain(`USING INDEX idx_memories_${index}`)
    expect(plan.startsWith(/namespace|written_by|since/.test(query) ? 'SEARCH' : 'SCAN')).toBe(true)
    if (index.includes('_')) expect(plan).toContain(`idx_memories_${index} (`)
    if (query.includes('since')) expect(plan).toContain('written_at>?')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  it('finds the other versions of an entry without reading all that is retired', async () => {
    const { save, remove, db, all } = start()
    const { ref } = (await save({ text: 'One', key: 'k' })).body
    const sql: string[] = []
    const prepare = db.prepare
    db.prepare = (text: string) => (sql.push(text), prepare(text))
    await remove(ref)
    const plan = all(`EXPLAIN QUERY PLAN ${sql.find((text) => text.includes('UNION ALL'))}`, 'x').map((row) => row.detail).join('; ')
    expect(plan).toContain('idx_memories_versions (namespace=? AND key=?)')
  })

  it.each(['limit=0', 'limit=2x', 'limit=-1', 'cursor=x', 'since=yesterday', 'since=session%2012', 'since=5', 'since=2026-02-30', 'since=2026-13-01', 'writen_by=a', 'namespace=a&namespace=b', 'retired=yes', 'namespace=A%20B'])('refuses %s', async (query) => {
    expect((await start().call(`/api/memories?${query}`)).status).toBe(400)
  })
})

describe('deleting a memory for good', () => {
  it('removes the text from the table and the keyword index, and names other versions', async () => {
    const { save, remove, indexed, checkIndex, call, all } = start()
    const old = (await save({ text: 'The secret is zebra', key: 'k' })).body.ref
    const now = (await save({ text: 'The secret is otter', key: 'k' })).body.ref
    expect(await remove(now)).toEqual({ status: 200, body: { ok: true, status: 'deleted', other_versions: [old] } })
    expect(indexed('otter')).toEqual([])
    expect((await remove(old)).body.other_versions).toEqual([])
    expect(all('SELECT * FROM memories')).toEqual([])
    checkIndex()
    expect((await call(`/api/memories/${old}`)).status).toBe(404)
    expect((await remove(old)).status).toBe(404)
  })

  it('names the version in use when an old one is deleted', async () => {
    const { save, remove } = start()
    const old = (await save({ text: 'The secret is zebra', key: 'k' })).body.ref
    const now = (await save({ text: 'The secret is still zebra', key: 'k' })).body.ref
    await save({ text: 'Another entry', key: 'other' })
    expect((await remove(old)).body.other_versions).toEqual([now])
  })

  it('deletes nothing when it cannot say which other versions there are', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { save, remove, list, db } = start()
    const { ref } = (await save({ text: 'x', key: 'k' })).body
    db.calls.failBatch = 1
    expect((await remove(ref)).status).toBe(500)
    expect((await list()).count).toBe(1)
  })

  it('needs an admin key', async () => {
    const { save, remove, list } = start()
    const { ref } = (await save({ text: 'Kept' })).body
    for (const key of [READ_KEY, MEMORY_KEY, INGEST_KEY]) expect((await remove(ref, key)).status).toBe(403)
    expect((await list()).count).toBe(1)
  })
})

describe('the table', () => {
  const bytes = (app: ReturnType<typeof start>) => app.all('SELECT block FROM memories_fts_data').map((row) => String.fromCharCode(...row.block)).join()

  it('leaves no trace of a retired or deleted text in the keyword index', async () => {
    const app = start()
    await app.save({ text: 'quixotrope', key: 'k' })
    expect(bytes(app)).toContain('quixotrope')
    await app.save({ text: 'other', key: 'k' })
    expect(bytes(app)).not.toContain('quixotrope')
  })

  it('refuses to change a text, and finds an entry again that is not retired any more', async () => {
    const { save, all, indexed, checkIndex } = start()
    await save({ text: 'zebra', key: 'k' })
    expect(() => all(`UPDATE memories SET text = 'x'`)).toThrow('never changes')
    all(`UPDATE memories SET retired_at = 1, retired_why = 'deleted', retired_by = 'x', retired_by_key = 'x'`)
    expect(indexed('zebra')).toEqual([])
    all('UPDATE memories SET retired_at = NULL, retired_why = NULL, retired_by = NULL, retired_by_key = NULL')
    expect(indexed('zebra')).toEqual(['zebra'])
    checkIndex()
  })
})

describe('the scope memory', () => {
  it('can be given to a new key, which saves under its name and cannot upload', async () => {
    const { call, save, list } = start()
    const { apiKey } = (await call('/api/auth/keys', { name: 'my-agent', scope: 'memory' }, ADMIN_KEY)).body
    expect((await save({ text: 'Hello' }, apiKey)).status).toBe(201)
    expect((await list()).results).toMatchObject([{ written_by: 'my-agent' }])
    expect((await call('/api/uploads/simple', [], apiKey)).body).toMatchObject({ required: 'ingest', held: 'memory' })
    expect((await save({ text: 'x' }, READ_KEY)).body).toMatchObject({ required: 'memory', held: 'read' })
  })
})

describe('the identity of a key', () => {
  it('is another one for a new key with the name of a revoked one, and the key list shows it', async () => {
    const { call, save, all } = start()
    for (const text of ['Before', 'After']) {
      const { apiKey } = (await call('/api/auth/keys', { name: 'agent', scope: 'memory' }, ADMIN_KEY)).body
      await save({ text, key: 'k' }, apiKey)
      await call('/api/auth/keys/agent', {}, ADMIN_KEY, 'DELETE')
    }
    const [before, after] = all('SELECT written_by, written_by_key, retired_by_key FROM memories ORDER BY rowid')
    expect([before.written_by, after.written_by]).toEqual(['agent', 'agent'])
    expect(before.written_by_key).not.toBe(after.written_by_key)
    expect(before.retired_by_key).toBe(after.written_by_key)
    const { keys } = (await call('/api/auth/keys', undefined, ADMIN_KEY)).body
    const ids = keys.filter((key: { name: string }) => key.name === 'agent').map((key: { id: string }) => key.id)
    expect(ids.sort()).toEqual([before.written_by_key, after.written_by_key].sort())
  })
})

describe('the cost of a call', () => {
  it('writes nothing to KV except when the key was used, and logs no text', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { save, list, kv } = start()
    const before = [...kv.keys()]
    const { ref } = (await save({ text: 'Private words', namespace: 'hidden' })).body
    await list('?namespace=hidden')
    await backgroundWork()
    expect([...kv.keys()].filter((key) => !before.includes(key) && !key.startsWith('keyused:'))).toEqual([])
    const lines = log.mock.calls.map(([line]) => JSON.parse(line))
    expect(lines).toMatchObject([{ method: 'POST', status: 201, authKeyName: 'memory' }, { method: 'GET', status: 200, authKeyName: 'read' }])
    expect(JSON.stringify(lines)).not.toMatch(new RegExp(`Private|hidden|${ref}`))
  })

  it('limits writes and reads of each key apart', async () => {
    const { save, call } = start()
    for (let n = 0; n < 30; n++) await save({ text: 'x' })
    const refused = await save({ text: 'x' })
    expect(refused).toMatchObject({ status: 429, body: { code: 'rate_limited' } })
    expect((await save({ text: 'x' }, INGEST_KEY)).status).toBe(200)
    expect((await call('/api/memories', undefined, MEMORY_KEY)).status).toBe(200)
  })
})
