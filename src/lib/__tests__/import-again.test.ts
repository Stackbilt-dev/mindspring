import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chat, deployment, turns } from './deployment'
import { ADMIN_KEY, INGEST_KEY, READ_KEY } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

type App = ReturnType<typeof deployment>
const FORGET = '/api/admin/deletions/forget'
const file = ['a', 'b', 'c'].map((id) => chat(id, turns(2)))
const remove = (app: App, path: string) => app.call(path, {}, ADMIN_KEY, 'DELETE')
const forget = (app: App, body: unknown, key = ADMIN_KEY) => app.call(FORGET, body, key)
const ids = (app: App) => app.all('SELECT id FROM conversations ORDER BY id').map((row) => row.id)

describe('importing deleted conversations again', () => {
  it('brings back all that were deleted by themselves, and they can be found', async () => {
    const app = deployment()
    await app.upload(file)
    for (const id of ['a', 'b', 'c']) await remove(app, `/api/conversations/${id}`)
    await remove(app, '/api/uploads/u1')
    await app.deliver()
    expect((await app.upload(file)).status.skipped.conversations).toEqual({ deleted: 3 })

    expect(await forget(app, { all: true })).toMatchObject({ status: 200, body: { forgotten: 3, note: expect.stringContaining('private') } })
    expect((await app.upload(file)).status).toMatchObject({ status: 'completed', indexedConversations: 3 })
    const fresh = deployment()
    await fresh.upload(file)
    expect(app.state()).toEqual(fresh.state())
    app.checkIndex()
  })

  it('can do that for one conversation, and the others stay deleted', async () => {
    const app = deployment()
    await app.upload(file)
    for (const id of ['a', 'b']) await remove(app, `/api/conversations/${id}`)
    await app.deliver()
    expect(await forget(app, { id: 'a' })).toMatchObject({ status: 200, body: { forgotten: 1 } })
    await app.upload(file)
    expect(ids(app)).toEqual(['a', 'c'])
  })

  it('needs no new upload when the file is still stored', async () => {
    const app = deployment()
    await app.upload(file)
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    await app.deliver()
    await remove(app, '/api/conversations/a')
    await app.deliver()
    await forget(app, { id: 'a' })
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    await app.deliver()
    expect(ids(app)).toEqual(['a', 'b', 'c'])
  })

  it('works before the rest of the conversation was deleted', async () => {
    const app = deployment()
    await app.upload(file)
    await remove(app, '/api/conversations/a')
    app.sent.length = 0 // The clean-up has not begun
    await forget(app, { id: 'a' })
    await app.upload(file)
    await remove(app, '/api/conversations/b')
    await app.deliver()
    expect(ids(app)).toEqual(['a', 'c'])
    expect(app.state().vectors).toHaveLength(4)
    app.checkIndex()
  })

  it('works while an upload is being deleted, and that puts nothing on the list', async () => {
    const app = deployment()
    await app.upload(file)
    await remove(app, '/api/conversations/a')
    await remove(app, '/api/uploads/u1')
    expect(await forget(app, { all: true })).toMatchObject({ status: 200, body: { forgotten: 1 } })
    await app.deliver()
    expect((await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).body.deleted_conversations).toBe(0)
    await app.upload(file)
    expect(ids(app)).toEqual(['a', 'b', 'c'])
  })

  it.each([{ all: true }, { id: 'old' }])('needs a file, also while the record from before v0.5 cannot be deleted yet: %j', async (body) => {
    const app = deployment()
    const record = () => app.kv.set('conv:old', JSON.stringify({ id: 'old', title: 'Old', text: 'human: private', create_time: 1, update_time: 1, source: 'claude', upload_id: 'gone' }))
    record()
    const { delete: deleteFromKv } = app.env.KV
    app.env.KV.delete = async () => { throw new Error('KV DELETE failed: daily limit') }
    await remove(app, '/api/conversations/old')
    await app.deliver(1)
    expect((await forget(app, body)).body.forgotten).toBe(1)
    app.env.KV.delete = deleteFromKv
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    app.sent.reverse() // The reindex comes first
    await app.deliver()
    expect([ids(app), app.kv.has('conv:old')]).toEqual([[], false])
    record() // KV can still show it for a while
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    await app.deliver()
    expect(ids(app)).toEqual([])
    await app.upload([chat('old', turns(2))])
    expect(ids(app)).toEqual(['old'])
  })

  it('needs a file, also when it is deleted and allowed again while its record from before v0.5 is copied', async () => {
    const app = deployment()
    for (const [id, upload_id] of [['a1', 'gone1'], ['old', 'gone2']]) {
      app.kv.set(`conv:${id}`, JSON.stringify({ id, title: 'Old', text: 'human: private', create_time: 1, update_time: 1, source: 'claude', upload_id }))
    }
    const { upsert } = app.index
    let requested = false
    app.index.upsert = async (vectors) => {
      // The other record is being copied, and this one comes next.
      if (!requested) {
        requested = true
        expect((await remove(app, '/api/conversations/old')).status).toBe(202)
        expect((await forget(app, { id: 'old' })).status).toBe(200)
      }
      return upsert(vectors)
    }
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    await app.deliver()
    expect([requested, ids(app)]).toEqual([true, ['a1']])
    expect(app.all("SELECT conversation_key FROM messages WHERE conversation_key NOT IN (SELECT key FROM conversations)")).toEqual([])
    await app.upload([chat('old', turns(2))])
    expect(ids(app)).toEqual(['a1', 'old'])
    app.checkIndex()
  })

  it('takes a conversation off the list a second time', async () => {
    const app = deployment()
    for (let round = 0; round < 2; round++) {
      await app.upload(file)
      await remove(app, '/api/conversations/a')
      await app.deliver()
      expect(await forget(app, { id: 'a' })).toMatchObject({ status: 200, body: { forgotten: 1 } })
    }
  })

  it('does nothing without an admin key or a clear request', async () => {
    const app = deployment()
    await app.upload(file)
    await remove(app, '/api/conversations/a')
    await app.deliver()
    for (const key of [READ_KEY, INGEST_KEY]) expect((await forget(app, { all: true }, key)).status).toBe(403)
    for (const body of [{}, [], { all: false }, { all: 'true' }, { id: '' }, { id: 1 }, { id: 'a', all: true }, { id: '', all: true }, { id: null, all: true }]) expect((await forget(app, body)).status, JSON.stringify(body)).toBe(400)
    expect((await forget(app, { id: 'b' })).status).toBe(404)
    expect(app.all('SELECT * FROM deleted_conversations')).toHaveLength(1)
  })
})
