import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chat, deployment, turns } from './deployment'
import { ADMIN_KEY } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

type App = ReturnType<typeof deployment>
const remove = (app: App, path: string) => app.call(path, {}, ADMIN_KEY, 'DELETE')
const reindex = async (app: App) => {
  await app.call('/api/admin/reindex', {}, ADMIN_KEY)
  await app.deliver()
}
const stored = (app: App) => app.all('SELECT id, upload_id FROM conversations ORDER BY id').map((row) => `${row.id} ${row.upload_id}`)
/** The same as a deployment that never had the deleted upload. */
const expectLike = async (app: App, file: unknown, message?: string) => {
  const fresh = deployment()
  await fresh.upload(file)
  expect(app.state(), message).toEqual(fresh.state())
  app.checkIndex()
  expect((await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).body, message).toMatchObject({ finished: true, problem: null })
  expect(app.deadLetters).toEqual([])
}

const older = [chat('same', turns(3)), chat('grown', turns(1)), chat('only-old', turns(2))]
const newer = [chat('same', turns(3)), chat('grown', turns(4), 2), chat('only-new', turns(2))]

describe('deleting an old upload loses nothing that a newer one has', () => {
  it('before the newer one is imported', async () => {
    const app = deployment()
    await app.upload(older)
    const { uploadId, key } = app.store(newer)
    await remove(app, '/api/uploads/u1')
    app.sent.push({ uploadId, r2Key: key })
    await app.deliver()
    expect(stored(app)).toEqual(['grown u2', 'only-new u2', 'same u2'])
    await expectLike(app, newer)
  })

  it('after the import of the newer one failed, when that is uploaded again', async () => {
    const app = deployment()
    await app.upload(older)
    const { upsert } = app.index
    app.index.upsert = async () => { throw new Error('Vectorize is down') }
    expect((await app.upload(newer)).status.status).toBe('failed')
    app.deadLetters.length = 0
    app.index.upsert = upsert
    await remove(app, '/api/uploads/u1')
    await app.deliver()
    expect((await app.upload(newer)).status.status).toBe('completed')
    await expectLike(app, newer)
  })

  it('at any moment while the newer one is imported', async () => {
    let at = 0
    for (let reached = true; reached; ) {
      at++
      reached = false
      const app = deployment()
      await app.upload(older)
      const { uploadId, key } = app.store(newer)
      const db = app.env.DB!
      const { prepare, batch } = db
      const { upsert } = app.index
      let calls = 0
      const request = async () => {
        if (reached || ++calls !== at) return
        reached = true
        expect((await remove(app, '/api/uploads/u1')).status).toBe(202)
      }
      db.batch = (async (statements: D1PreparedStatement[]) => {
        await request()
        return batch.call(db, statements)
      }) as typeof batch
      // A single query: the request comes in right after it.
      db.prepare = ((sql: string) => {
        const statement = prepare.call(db, sql)
        const { bind } = statement
        statement.bind = (...params: unknown[]) => {
          const bound = bind.apply(statement, params)
          const { all } = bound
          bound.all = (async () => {
            const result = await all.call(bound)
            await request()
            return result
          }) as typeof all
          return bound
        }
        return statement
      }) as typeof prepare
      app.index.upsert = async (vectors) => {
        await request()
        return upsert(vectors)
      }
      app.sent.push({ uploadId, r2Key: key })
      await app.deliver()
      Object.assign(db, { prepare, batch })
      if (!reached) await remove(app, '/api/uploads/u1')
      await app.deliver()
      expect(stored(app), `call ${at}`).toEqual(['grown u2', 'only-new u2', 'same u2'])
      await expectLike(app, newer, `call ${at}`)
    }
    expect(at).toBeGreaterThan(5)
  })
})

describe('conversations deleted with an upload', () => {
  it('come back when the same file is uploaded again', async () => {
    const app = deployment()
    await app.upload(older)
    await remove(app, '/api/uploads/u1')
    await app.deliver()
    expect(stored(app)).toEqual([])
    expect((await app.upload(older)).status).toMatchObject({ status: 'completed', indexedConversations: 3 })
    await expectLike(app, older)
  })

  it('come back from an older upload when that is imported again, unless they were deleted by themselves', async () => {
    const app = deployment()
    await app.upload(older)
    await reindex(app)
    await app.upload(newer)
    await remove(app, '/api/conversations/grown')
    const { body } = await remove(app, '/api/uploads/u2')
    expect(body).toMatchObject({ conversations: 2, note: expect.stringContaining('/api/admin/reindex') })
    await app.deliver()
    expect(stored(app)).toEqual(['only-old u1'])
    await reindex(app)
    expect(stored(app)).toEqual(['only-old u1', 'same u1'])
    await expectLike(app, [older[0], older[2]])
  })

  it('come back from an older upload also when that is imported again before the deletion has finished', async () => {
    const app = deployment()
    const many = (day: number) => Array.from({ length: 160 }, (_, n) => chat(`c${n}`, turns(day), day))
    await app.upload(many(1))
    await app.upload(many(2))
    await reindex(app)
    await remove(app, '/api/uploads/u2')
    app.delays.length = 0
    await reindex(app)
    const { body } = await app.call('/api/admin/reindex', undefined, ADMIN_KEY)
    expect(body).toMatchObject({ phase: 'finished', files: { imported: 1, failed: 0 }, incomplete_files: [] })
    expect(app.delays.filter((seconds) => seconds > 0)).toEqual([]) // Nothing had to wait and try again
    await expectLike(app, many(1))
  })

  it('are not mentioned in the reply when there are none', async () => {
    const app = deployment()
    await app.upload(older)
    await app.upload(older)
    expect((await remove(app, '/api/uploads/u1')).body).toMatchObject({ conversations: 0 })
    expect((await remove(app, '/api/uploads/u1')).body.note).toBeUndefined()
  })

  it('do not come back from their records from before v0.5, and those are deleted', async () => {
    const app = deployment()
    const record = (id: string, upload_id: string) => app.kv.set(`conv:${id}`, JSON.stringify({ id, title: 'Old', text: 'human: old words', create_time: 1, update_time: 1, source: 'claude', upload_id }))
    const records = () => [...app.kv.keys()].filter((key) => key.startsWith('conv:')).sort()
    await app.upload(older)
    // Versions before v0.5 kept the first upload that had a conversation. The file of `gone` is not there any more.
    const all: Array<[string, string]> = [['same', 'gone'], ['made-up', 'u1'], ['other', 'gone']]
    for (const [id, upload] of all) record(id, upload)
    await reindex(app)
    await remove(app, '/api/uploads/u1')
    await reindex(app)
    expect(records()).toEqual(['conv:other'])
    // KV can still show deleted records for a while.
    for (const [id, upload] of all) record(id, upload)
    await reindex(app)
    expect(stored(app)).toEqual(['other gone'])
  })
})
