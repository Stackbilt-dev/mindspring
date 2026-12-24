import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../../index'
import { VectorStore } from '../vectorize'
import {
  ADMIN_KEY,
  INGEST_KEY,
  READ_KEY,
  fakeContext,
  fakeEnv,
  type FakeEnvOptions,
  type FakeVector,
} from './fake-env'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const conversation = (n: number, score: number): FakeVector => ({
  id: `c${n}`,
  score,
  metadata: { id: `c${n}`, title: `Chat ${n}`, text_preview: 'text', source: 'gpt' },
})
const chunk = (n: number, score: number, notebook = uuid(1)): FakeVector => ({
  id: `k${n}`,
  score,
  metadata: { id: `k${n}`, title: `Chunk ${n}`, text_preview: 'text', source: 'doc', notebook_id: notebook },
})
const many = <T>(count: number, make: (n: number) => T) => Array.from({ length: count }, (_, n) => make(n))

function client(options: FakeEnvOptions) {
  const fake = fakeEnv(options)
  return async (path: string, body?: unknown, key = READ_KEY) => {
    const res = await worker.fetch(
      new Request(`https://example.test${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      }),
      fake.env,
      fakeContext
    )
    const text = await res.text()
    return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text }
  }
}

const notebook = `/api/v2/workspaces/w/notebooks/${uuid(1)}`
const notebookRow = { id: uuid(1), title: 'Notes', chunk_count: 3 }
const ids = (body: { results: Array<{ id: string }> }) => body.results.map((r) => r.id)

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))
afterEach(() => void vi.restoreAllMocks())

describe('conversation search', () => {
  it('accepts limit=100 and returns at most 50', async () => {
    const res = await client({ vectors: many(80, (n) => conversation(n, 0.9)) })('/api/search?q=x&limit=100')
    expect(res.status).toBe(200)
    expect(res.body.count).toBe(50)
  })

  it('leaves notebook chunks out of search, chat sources, similar and browse', async () => {
    const vectors = [chunk(1, 0.95), conversation(1, 0.9), conversation(2, 0.8)]
    const search = await client({ vectors })('/api/search?q=x&limit=2')
    expect(ids(search.body)).toEqual(['c1', 'c2'])
    const chat = await client({ vectors })('/api/chat', { question: 'x' })
    expect(chat.body.sources.map((s: { id: string }) => s.id)).toEqual(['c1', 'c2'])

    const fake = fakeEnv({ vectors })
    fake.kv.set('conv:c1', JSON.stringify({ id: 'c1', title: 'Chat 1', text: 'text' }))
    fake.kv.set('convmeta:c1', JSON.stringify({ id: 'c1', source: 'gpt' }))
    fake.kv.set('convmeta:k1', JSON.stringify({ id: 'k1', source: 'doc' }))
    const get = async (path: string) => {
      const req = new Request(`https://example.test${path}`, { headers: { 'X-API-Key': READ_KEY } })
      return (await worker.fetch(req, fake.env, fakeContext)).json() as Promise<any>
    }
    expect(ids(await get('/api/conversations/c1/similar'))).toEqual(['c2'])
    expect((await get('/api/conversations')).conversations.map((c: { id: string }) => c.id)).toEqual(['c1'])
  })

  it('says when notebook chunks crowded out conversations', async () => {
    const vectors = [...many(60, (n) => chunk(n, 0.9)), conversation(1, 0.5)]
    const search = await client({ vectors })('/api/search?q=x')
    expect(search.body).toMatchObject({ count: 0, incomplete: true })
    const chat = await client({ vectors })('/api/chat', { question: 'x' })
    expect(chat.body.answer).toContain('notebook')
  })

  it('says so in chat and similar too when there are some results', async () => {
    const vectors = [conversation(1, 0.95), ...many(60, (n) => chunk(n, 0.9)), conversation(2, 0.5)]
    const kv = { 'conv:c9': JSON.stringify({ id: 'c9', title: 'Chat 9', text: 'text' }) }
    const chat = await client({ vectors })('/api/chat', { question: 'x' })
    expect(chat.body).toMatchObject({ sources: [{ id: 'c1' }], incomplete: true })
    const similar = await client({ vectors, kv })('/api/conversations/c9/similar')
    expect(similar.body).toMatchObject({ results: [{ id: 'c1' }], incomplete: true })
  })

  it('keeps the threshold, the page size of similar, and incomplete on failed or empty chats', async () => {
    const low = await client({ vectors: [conversation(1, 0.2)] })('/api/search?q=x&threshold=0.5')
    expect(low.body.count).toBe(0)
    const kv = { 'conv:c0': JSON.stringify({ id: 'c0', title: 'Chat 0', text: 'text' }) }
    const similar = await client({ vectors: many(9, (n) => conversation(n, 0.9)), kv })('/api/conversations/c0/similar?limit=3')
    expect(ids(similar.body)).toEqual(['c1', 'c2', 'c3'])
    const crowd = many(60, (n) => chunk(n, 0.9))
    expect((await client({ vectors: crowd })('/api/chat', { question: 'x' })).body.incomplete).toBe(true)
    const textModel = () => { throw new Error('3040: busy') }
    const failed = await client({ vectors: [conversation(1, 0.95), ...crowd], textModel })('/api/chat', { question: 'x' })
    expect(failed).toMatchObject({ status: 502, body: { incomplete: true } })
  })

  it.each(['abc', '-5', '0', ''])('answers limit=%j with 400 instead of an empty result', async (limit) => {
    const kv = { 'conv:c0': JSON.stringify({ id: 'c0', title: 'Chat 0', text: 'text' }) }
    const call = client({ vectors: many(9, (n) => conversation(n, 0.9)), kv })
    for (const path of ['/api/search?q=x&', '/api/conversations?', '/api/conversations/c0/similar?']) {
      expect((await call(`${path}limit=${limit}`)).status).toBe(400)
      expect((await call(`${path}limit=${limit}`, undefined, 'ms_unknown')).status).toBe(401)
    }
  })

  it('does not call a small library or a full page of results incomplete', async () => {
    const small = await client({ vectors: [chunk(1, 0.9), conversation(1, 0.8)] })('/api/search?q=x')
    expect(small.body).toMatchObject({ count: 1, incomplete: false })
    const full = await client({ vectors: many(60, (n) => conversation(n, 0.9)) })('/api/search?q=x&limit=10')
    expect(full.body).toMatchObject({ count: 10, incomplete: false })
  })

  it('does not call a result incomplete when the rest score too low anyway', async () => {
    const vectors = [...many(60, (n) => chunk(n, 0.1)), conversation(1, 0.9)]
    const res = await client({ vectors })('/api/search?q=x')
    expect(res.body).toMatchObject({ count: 1, incomplete: false })
  })
})

describe('notebook search', () => {
  it('finds a chunk that ranks below 50 others', async () => {
    const vectors = [...many(80, (n) => conversation(n, 0.9)), chunk(1, 0.4)]
    const call = client({ vectors, rows: [notebookRow] })
    expect(ids((await call(`${notebook}/search`, { query: 'x' })).body)).toEqual(['k1'])
    expect(ids((await call('/api/v2/workspaces/w/search', { query: 'x' })).body)).toEqual(['k1'])
    const chat = await call(`${notebook}/chat`, { message: 'x' })
    expect(chat.body.citations).toHaveLength(1)
    expect(chat.body.citations[0].score).toBe(0.4)
  })

  it('never returns another notebook, even if Vectorize ignores the filter', async () => {
    const vectors = [chunk(1, 0.95, uuid(2)), conversation(1, 0.9), chunk(2, 0.4)]
    const call = client({ vectors, rows: [notebookRow], filterIgnored: true })
    expect(ids((await call(`${notebook}/search`, { query: 'x' })).body)).toEqual(['k2'])
    expect(ids((await call('/api/v2/workspaces/w/search', { query: 'x' })).body)).toEqual(['k2'])
    const chat = await call(`${notebook}/chat`, { message: 'x' })
    expect(chat.body.citations.map((c: { chunkId: string }) => c.chunkId)).toEqual(['k2'])
  })

  it('answers from the full chunk, not its preview', async () => {
    const fake: FakeEnvOptions = { vectors: [chunk(1, 0.9)], rows: [notebookRow], kv: { 'conv:k1': JSON.stringify({ id: 'k1', text: 'The full chunk' }) } }
    const res = await client(fake)(`${notebook}/search`, { query: 'x' })
    expect(res.body.results[0].text).toBe('The full chunk')
  })

  it('asks about the searched notebook when explaining an empty result', async () => {
    const counts: unknown[][] = []
    const rows = (sql: string, params: unknown[]) => {
      if (sql.includes('COUNT(*) AS chunk_count') && sql.includes('COALESCE')) counts.push(params)
      return [notebookRow]
    }
    await client({ rows })(`${notebook}/search`, { query: 'x' })
    await client({ rows })(`${notebook}/chat`, { message: 'x' })
    expect(counts).toEqual([['w', uuid(1)], ['w', uuid(1)]])
  })

  it('searches more notebooks than one filter can hold, best first', async () => {
    const rows = many(130, (n) => ({ id: uuid(n), title: `N${n}` }))
    const vectors = [chunk(1, 0.5, uuid(0)), chunk(2, 0.9, uuid(129)), chunk(3, 0.7, uuid(64)), chunk(4, 1, uuid(500))]
    const res = await client({ vectors, rows })('/api/v2/workspaces/w/search', { query: 'x', limit: 2 })
    expect(ids(res.body)).toEqual(['k2', 'k3'])
    expect(res.body.results[0].notebook_title).toBe('N129')
  })

  it('tells "nothing matched" from "not searchable yet" and invents no citations', async () => {
    const empty = await client({ rows: [{ ...notebookRow, chunk_count: 0 }] })(`${notebook}/chat`, { message: 'x' })
    expect(empty.body).toEqual({ response: 'No matching notebook sources found.', citations: [] })
    const unindexed = { ...chunk(1, 0.9), notInMetadataIndex: true }
    const old = await client({ vectors: [unindexed], rows: [notebookRow] })(`${notebook}/chat`, { message: 'x' })
    expect(old.body.citations).toEqual([])
    expect(old.body.response).toContain('not searchable yet')
  })

  it('adds a note to a search only when stored chunks are not searchable', async () => {
    const unindexed = [{ ...chunk(1, 0.9), notInMetadataIndex: true }]
    for (const path of [`${notebook}/search`, '/api/v2/workspaces/w/search']) {
      const old = await client({ vectors: unindexed, rows: [notebookRow] })(path, { query: 'x' })
      expect(old.body).toMatchObject({ count: 0, note: expect.stringContaining('not searchable yet') })
      const low = await client({ vectors: [chunk(1, 0.2)], rows: [notebookRow] })(path, { query: 'x', threshold: 0.5 })
      expect(low.body.count).toBe(0)
      expect(low.body.note).toBeUndefined()
    }
  })

  it('stores the notebook ID that search filters on', async () => {
    const fake = fakeEnv()
    const record = { id: 'k1', title: 'T', text: 'x', create_time: 1, update_time: 1, source: 'doc' as const, upload_id: 'u', notebook_id: 'n1' }
    const store = new VectorStore(fake.env)
    await store.upsert([{ id: 'k1', vector: [0.1], record }])
    expect((await store.searchNotebooks([0.1], ['n1'], 5, 0)).results.map((r) => r.id)).toEqual(['k1'])
    expect((await store.searchConversations([0.1], 5, 0)).results).toEqual([])
  })

  it.each([['abc'], [-1], [2], [[]]])('rejects threshold %j instead of finding nothing', async (threshold) => {
    for (const path of [`${notebook}/search`, '/api/v2/workspaces/w/search']) {
      const res = await client({ vectors: [chunk(1, 0.9)], rows: [notebookRow] })(path, { query: 'x', threshold })
      expect(res.status).toBe(400)
    }
  })

  it('names the source in each citation', async () => {
    const one = chunk(1, 0.9)
    const vectors = [{ ...one, metadata: { ...one.metadata, source_id: 's1' } }]
    const res = await client({ vectors, rows: [notebookRow] })(`${notebook}/chat`, { message: 'x' })
    expect(res.body.citations[0]).toMatchObject({ sourceId: 's1', chunkId: 'k1' })
  })

  it.each([[2.5, 2], [0, 1], [-3, 1], ['abc', 1], [500, 50]])('turns limit %s into %s', async (limit, count) => {
    const vectors = many(60, (n) => chunk(n, 0.9))
    for (const path of [`${notebook}/search`, '/api/v2/workspaces/w/search']) {
      const res = await client({ vectors, rows: [notebookRow] })(path, { query: 'x', limit })
      expect(res.body.count).toBe(count)
    }
  })

  it('returns 404 when the notebook lookup finds nothing', async () => {
    const res = await client({ vectors: [chunk(1, 0.9)], rows: [] })(`${notebook}/chat`, { message: 'x' })
    expect(res.status).toBe(404)
  })
})

describe('when search fails', () => {
  it.each([
    ['/api/search?q=x', undefined],
    ['/api/chat', { question: 'x' }],
    [`${notebook}/search`, { query: 'x' }],
    [`${notebook}/chat`, { message: 'x' }],
    ['/api/v2/workspaces/w/search', { query: 'x' }],
  ])('%s says so', async (path, body) => {
    const failures = [
      ['search_failed', { vectorizeDown: true }],
      ['ai_quota_exceeded', { aiError: '3036: internal detail' }],
    ] as const
    for (const [code, down] of failures) {
      const res = await client({ ...down, rows: [notebookRow] })(path, body)
      expect(res.status).toBe(502)
      expect(res.body.code).toBe(code)
      expect(JSON.stringify(res.body)).not.toContain('internal detail')
      // Log events keep strings but drop an error's cause
      const logged = vi.mocked(console.error).mock.calls.flat().map(String).join()
      expect(logged).toContain('internal detail')
      vi.mocked(console.error).mockClear()
    }
  })
})

describe('POST /api/admin/notebook-vectors/rewrite', () => {
  const chunkIds = many(45, (n) => `k${String(n).padStart(2, '0')}`)
  const options = (): FakeEnvOptions => ({
    vectors: chunkIds.slice(1).map((id) => ({ ...chunk(0, 0.9), id, notInMetadataIndex: true })),
    rows: (sql, params) =>
      sql.includes('FROM chunks c')
        ? chunkIds.filter((id) => id > String(params[0])).slice(0, Number(params[1])).map((id) => ({ id }))
        : [notebookRow],
  })
  const path = '/api/admin/notebook-vectors/rewrite'

  it('needs an admin key', async () => {
    expect((await client(options())(path, {}, READ_KEY)).status).toBe(403)
    expect((await client(options())(path, {}, INGEST_KEY)).status).toBe(403)
  })

  it('answers a bad body with 400 and a Vectorize failure with 502', async () => {
    for (const body of [{ cursor: 5 }, [], 'x']) {
      expect((await client(options())(path, body, ADMIN_KEY)).status).toBe(400)
    }
    const fake = fakeEnv(options())
    const empty = new Request(`https://example.test${path}`, { method: 'POST', headers: { 'X-API-Key': ADMIN_KEY } })
    expect((await worker.fetch(empty, fake.env, fakeContext)).status).toBe(400)
    const down = await client({ ...options(), vectorizeDown: true })(path, {}, ADMIN_KEY)
    expect(down.status).toBe(502)
    expect(down.body.code).toBe('search_failed')
  })

  it('makes older chunks searchable, page by page, and reports missing ones', async () => {
    const call = client(options())
    const search = async () => (await call(`${notebook}/search`, { query: 'x', limit: 50 })).body.count
    expect(await search()).toBe(0)
    let cursor: string | null = ''
    let pages = 0
    const missing: string[] = []
    while (cursor !== null && pages < 10) {
      const { body } = await call(path, { cursor }, ADMIN_KEY)
      cursor = body.next_cursor
      missing.push(...body.missing)
      pages++
    }
    expect(pages).toBe(3)
    expect(missing).toEqual(['k00'])
    expect(await search()).toBe(44)
  })
})
