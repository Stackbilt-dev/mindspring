import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import migration from '../../../migrations/0007_deletion.sql?raw'
import { chat, deployment, turns } from './deployment'
import { ADMIN_KEY, INGEST_KEY, READ_KEY } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type App = ReturnType<typeof deployment>
const remove = (app: App, path: string, key = ADMIN_KEY) => app.call(path, {}, key, 'DELETE')
const removeEverything = (app: App) => app.call('/api/admin/delete-everything', { confirm: 'delete everything' }, ADMIN_KEY)
const left = async (app: App) => (await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).body
const reindex = async (app: App) => {
  await app.call('/api/admin/reindex', {}, ADMIN_KEY)
  await app.deliver()
  return (await app.call('/api/admin/reindex', undefined, ADMIN_KEY)).body
}
const ids = (app: App) => app.all('SELECT id FROM conversations ORDER BY id').map((row) => row.id)
const secret = (id: string, word: string, day = 1) => chat(id, [[`Where is ${word}?`, `Behind the ${word} door.`], ...turns(day + 1)], day, `About ${word}`)
/** Later than any deletion in these tests. */
const LATER = 100_000
const SHOWN = ['apikey:', 'keyused:', 'flowlog:', 'ratelimit:']

/** What versions before v0.5 stored for a conversation. */
const oldRecord = (app: App, id: string, upload_id: string, text = 'human: hello', extra = {}) => {
  app.kv.set(`conv:${id}`, JSON.stringify({ id, title: 'Old', text, create_time: 1, update_time: 1, source: 'claude', upload_id, ...extra }))
  app.kv.set(`convmeta:${id}`, JSON.stringify({ id, title: 'Old', text_preview: text, create_time: 1, source: 'claude' }))
  if (!('notebook_id' in extra)) app.kv.set(`processed:${id}`, '1')
  app.vectors.push({ id, score: 0.9, metadata: {} })
}
const notebookWith = (app: App, key: string) => {
  app.all(`INSERT OR IGNORE INTO notebooks (id, workspace_id, title, type, instructions, created_at, updated_at) VALUES ('nb', 'ws', 'Mine', 'research', '', '', '')`)
  app.all(`INSERT INTO sources (id, workspace_id, notebook_id, title, type, r2_object_key, content_hash, status, created_at) VALUES (?, 'ws', 'nb', 'S', 'chat_export', ?, '', 'indexed', '')`, key, key)
  oldRecord(app, 'chunk', 'job', 'chunk text', { source: 'doc', notebook_id: 'nb' })
}
/** Every place in which text can be stored, as one string. */
const everywhere = (app: App) =>
  JSON.stringify([
    app.state(),
    app.all('SELECT * FROM reindex_files'),
    app.all('SELECT * FROM deletion_jobs'),
    app.all('SELECT * FROM old_records_to_delete'),
    app.files,
    [...app.kv].filter(([key]) => !SHOWN.some((prefix) => key.startsWith(prefix))).sort(),
    app.vectors.map((v) => v.id),
  ])
const withoutTimes = (text: string) => text.replace(/20\d\d-[\d-]+T[\d:.]+Z/g, 'time').replace(/("requested_at":)[\d.]+/g, '$10')
const orphans = (app: App) =>
  ['messages', 'conversation_chunks', 'stale_vectors'].flatMap((table) => app.all(`SELECT conversation_key FROM ${table} WHERE conversation_key NOT IN (SELECT key FROM conversations)`))
const expectClean = async (app: App) => {
  expect(orphans(app)).toEqual([])
  app.checkIndex()
  const chunks = app.all(`SELECT conversation_key || ':' || n AS id FROM conversation_chunks ORDER BY id`).map((row) => row.id)
  expect(app.state().vectors).toEqual(chunks)
  expect(await left(app)).toMatchObject({ finished: true, conversations_left: 0, jobs: [], problem: null })
  expect(app.deadLetters).toEqual([])
}

describe('deleting one conversation', () => {
  it('hides it at once, and then deletes its text, keyword index and vectors', async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra'), secret('b', 'otter')])
    const { status, body } = await remove(app, '/api/conversations/a')
    expect(status).toBe(202)
    expect(body.still_in).toMatchObject({ upload: { upload_id: 'u1', file_name: 'conversations.json' }, notebooks: [] })
    expect(body.note).toContain('/api/uploads/u1')

    // Before the queue has done anything.
    expect((await app.call('/api/conversations/a')).status).toBe(404)
    expect((await app.call('/api/conversations')).body.conversations.map((c: { id: string }) => c.id)).toEqual(['b'])
    for (const q of ['zebra', 'Behind+the+zebra+door']) expect(JSON.stringify((await app.call(`/api/search?q=${q}`)).body.results)).not.toContain('zebra')
    expect(await left(app)).toMatchObject({ finished: false, conversations_left: 1 })

    await app.deliver()
    await expectClean(app)
    expect(JSON.stringify(app.state())).not.toContain('zebra')
    expect(app.find('zebra')).toEqual([])
    expect(app.find('otter')).toHaveLength(2)
    expect(app.files['uploads/u1/conversations.json']).toContain('zebra')
  })

  it.each([['one conversation', (app: App) => remove(app, '/api/conversations/a')], ['everything', removeEverything]] as const)(
    'leaves none of its words in the data of the keyword index, for %s',
    async (_, run) => {
      const app = deployment()
      await app.upload([...Array.from({ length: 200 }, (_, n) => chat(`c${n}`, turns(20))), secret('a', 'xylophone')])
      const blocks = () => app.all('SELECT block FROM messages_fts_data').filter((row) => new TextDecoder('latin1').decode(row.block as Uint8Array).includes('xylophone')).length
      expect(blocks()).toBeGreaterThan(0)
      await run(app)
      await app.deliver()
      expect(blocks()).toBe(0)
      await expectClean(app)
    }
  )

  it('does not say it has finished while an old record is still there', async () => {
    const app = deployment()
    oldRecord(app, 'a', 'gone', 'human: zebra')
    const original = app.env.KV.delete
    app.env.KV.delete = async () => { throw new Error('KV DELETE failed: daily limit') }
    await remove(app, '/api/conversations/a')
    await app.deliver(3)
    expect(await left(app)).toMatchObject({ finished: false, problem: expect.stringContaining('daily limit') })
    app.env.KV.delete = original
    await app.deliver()
    expect(everywhere(app)).not.toContain('zebra')
    await expectClean(app)
  })

  it('does not crowd out the other results while its text is being deleted', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 150 }, (_, n) => secret(`c${n}`, 'zebra')))
    await app.upload([chat('kept', [['Is the zebra still there, behind the zebra door, or is it somewhere else?', 'Yes.']])])
    await remove(app, '/api/uploads/u1')
    for (const q of ['zebra', 'behind the zebra door']) {
      const { results } = (await app.call(`/api/search?q=${encodeURIComponent(q)}&limit=5`)).body
      expect(results.map((r: { id: string }) => r.id), q).toEqual(['kept'])
    }
  })

  it('does not crowd out similar conversations either', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 30 }, (_, n) => secret(`c${n}`, 'zebra')))
    await app.upload([secret('kept', 'zebra'), secret('also-kept', 'zebra stripes')])
    await remove(app, '/api/uploads/u1')
    const { status, body } = await app.call('/api/conversations/kept/similar?limit=5')
    expect(status).toBe(200)
    expect(body.results.map((r: { id: string }) => r.id)).toEqual(['also-kept'])
  })

  it('stays deleted when any export contains it again, and the import says so', async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra'), secret('b', 'otter')])
    await remove(app, '/api/conversations/a')
    const { status } = await app.upload([secret('a', 'zebra', 5), secret('c', 'heron')])
    expect(status).toMatchObject({ status: 'completed', indexedConversations: 1, skipped: { conversations: { deleted: 1 }, examples: [{ id: null, reason: 'deleted' }] } })
    expect((await reindex(app)).files).toMatchObject({ imported: 2, failed: 0 })
    expect(ids(app)).toEqual(['b', 'c'])
    await expectClean(app)
    // What is remembered does not say what it was.
    expect(app.all('SELECT * FROM deleted_conversations')).toEqual([{ key: expect.stringMatching(/^[0-9a-f]{32}$/) }])
  })

  it('also deletes what versions before v0.5 stored, and does not import that again', async () => {
    const app = deployment()
    oldRecord(app, 'a', 'gone', 'human: zebra')
    oldRecord(app, 'b', 'gone')
    const { status, body } = await remove(app, '/api/conversations/a')
    expect([status, body.still_in.upload]).toEqual([202, null])
    await reindex(app)
    expect(ids(app)).toEqual(['b'])
    expect([...app.kv.keys()].filter((key) => /^(conv|convmeta|processed):/.test(key)).sort()).toEqual(['conv:b', 'convmeta:b', 'processed:b'])
    expect(app.vectors.map((v) => v.id)).toEqual(['b'])
    await expectClean(app)
  })

  it.each(['processed:a', 'convmeta:a'])('deletes %s of an earlier version, also without a record', async (key) => {
    const app = deployment()
    await app.upload([secret('a', 'zebra')])
    app.kv.set(key, 'zebra')
    await remove(app, '/api/conversations/a')
    await app.deliver()
    expect(app.kv.has(key)).toBe(false)
  })

  it('takes a record that could not be copied off the list of failures', async () => {
    const app = deployment({ aiError: '5006: bad input' })
    oldRecord(app, 'a', 'gone')
    expect((await reindex(app)).incomplete_files).toMatchObject([{ file: 'conv:a' }])
    app.settings.aiError = undefined
    await remove(app, '/api/conversations/a')
    await app.deliver()
    expect(everywhere(app)).not.toContain('conv:a')
    await expectClean(app)
  })

  it('never deletes a notebook chunk, and knows what does not exist', async () => {
    const app = deployment()
    notebookWith(app, 'uploads/u9/notes.md')
    for (const id of ['chunk', 'missing', 'x'.repeat(600)]) expect((await remove(app, `/api/conversations/${id}`)).status).toBe(404)
    expect(app.kv.has('conv:chunk')).toBe(true)
    expect(app.vectors.map((v) => v.id)).toEqual(['chunk'])
    expect(app.sent).toEqual([])
  })

  it('names notebooks that have a copy', async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra')])
    notebookWith(app, 'uploads/u1/conversations.json')
    expect((await remove(app, '/api/conversations/a')).body.still_in.notebooks).toEqual([{ id: 'nb', workspace_id: 'ws', title: 'Mine' }])
  })

  it('finds a conversation whose ID needs escaping in a URL', async () => {
    const app = deployment()
    await app.upload([secret('a/b?c%d', 'zebra')])
    expect((await remove(app, `/api/conversations/${encodeURIComponent('a/b?c%d')}`)).status).toBe(202)
    await app.deliver()
    expect(ids(app)).toEqual([])
    await expectClean(app)
  })

  it('works through a conversation with more messages and vectors than fit in one step', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(1700)), secret('b', 'otter')])
    await remove(app, '/api/conversations/a')
    app.db.calls.limit = 50
    const { messages, deliveries } = await app.deliver(Infinity, () => void (app.db.calls.queries = 0))
    app.db.calls.limit = Infinity
    expect(deliveries).toBe(messages)
    expect(ids(app)).toEqual(['b'])
    await expectClean(app)
  })
})

describe('deleting an upload', () => {
  it('deletes the file and the conversations last imported from it', async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra'), secret('b', 'otter')])
    await app.upload([chat('a', turns(4), 5), secret('c', 'heron')])
    const { status, body } = await remove(app, '/api/uploads/u2')
    expect([status, body.conversations, body.notebooks]).toEqual([202, 2, []])
    expect((await app.call('/api/conversations/a')).status).toBe(404)
    await app.deliver()
    expect(Object.keys(app.files)).toEqual(['uploads/u1/conversations.json'])
    expect(app.kv.has('upload:u2')).toBe(false)
    expect((await app.call('/api/uploads/u2/status', undefined, INGEST_KEY)).status).toBe(404)
    expect(ids(app)).toEqual(['b'])
    // u1 still has an earlier version of a.
    await reindex(app)
    expect(ids(app)).toEqual(['a', 'b'])
    expect(app.find('zebra')).not.toEqual([])
    await expectClean(app)
  })

  it('deletes its old records, and those of its conversations', async () => {
    const app = deployment()
    await app.upload([secret('kept', 'otter')])
    await app.upload([secret('newer', 'heron')])
    // The old version kept the first upload of a conversation, so `newer` has old text from u1.
    for (const [id, upload] of [['newer', 'u1'], ['made-up', 'u1'], ['kept', 'gone'], ['other', 'gone']]) oldRecord(app, id, upload)
    notebookWith(app, 'uploads/u8/notes.md')
    await reindex(app)
    app.all(`UPDATE conversations SET upload_id = 'u2' WHERE id = 'newer'`)
    await remove(app, '/api/uploads/u1')
    await app.deliver()
    expect(ids(app)).toEqual(['newer', 'other'])
    expect([...app.kv.keys()].filter((key) => /^conv(meta)?:/.test(key)).sort()).toEqual(['conv:chunk', 'conv:other', 'convmeta:chunk', 'convmeta:other'])
    expect(app.vectors.map((v) => v.id)).toEqual(['other', 'chunk'])
    const { status } = await app.upload([secret('made-up', 'zebra')])
    expect(status).toMatchObject({ indexedConversations: 1, skipped: { conversations: {} } })
    await expectClean(app)
  })

  it('refuses while it is not known which file a conversation was last imported from', async () => {
    const app = deployment()
    app.store([secret('a', 'zebra')])
    app.kv.set('processed:a', '1')
    expect((await remove(app, '/api/uploads/u1')).status).toBe(409)
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    expect((await remove(app, '/api/uploads/u1')).status).toBe(409)
    await app.deliver()
    expect((await remove(app, '/api/uploads/u1')).status).toBe(202)
  })

  it('takes nothing from an older upload when it is deleted while it is imported', async () => {
    const list = (day: number) => Array.from({ length: 300 }, (_, n) => secret(`c${n}`, 'zebra', day))
    for (const [at, hidden] of [[1, 0], [2, 100], [3, 200]]) {
      const app = deployment()
      await app.upload(list(1))
      const { uploadId, key } = app.store(list(5))
      const { batch } = app.env.DB!
      let writes = 0
      let reply
      app.env.DB!.batch = (async (statements: D1PreparedStatement[]) => {
        // Each 100 conversations take two: one to store them and one to mark them ready.
        if (++writes === 2 * at - 1) {
          app.env.DB!.batch = batch
          reply = await remove(app, `/api/uploads/${uploadId}`)
        }
        return batch.call(app.env.DB!, statements)
      }) as typeof batch
      app.sent.push({ uploadId, r2Key: key })
      const { deliveries, messages } = await app.deliver()
      expect(deliveries).toBe(messages) // Not a failure to try again
      expect(reply).toMatchObject({ status: 202, body: { conversations: hidden } })
      expect(ids(app)).toHaveLength(300 - hidden)
      expect(app.all('SELECT DISTINCT upload_id FROM conversations')).toEqual([{ upload_id: 'u1' }])
      expect(app.all('SELECT * FROM deleted_conversations')).toEqual([])
      expect(app.sent).toEqual([])
      await expectClean(app)
    }
  })

  it('says which notebooks keep a copy, and leaves that alone', async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra')])
    notebookWith(app, 'uploads/u1/conversations.json')
    const { body } = await remove(app, '/api/uploads/u1')
    expect(body).toMatchObject({ notebooks: [{ id: 'nb', title: 'Mine' }], note: expect.stringContaining('copy') })
    await app.deliver()
    expect(app.files).toEqual({})
    expect(app.kv.has('conv:chunk')).toBe(true)
  })

  it('imports nothing from an upload that was still waiting, or is completed later', async () => {
    const app = deployment()
    const { key } = app.store([secret('a', 'zebra')])
    const file = app.files[key]
    const waiting = { uploadId: 'u1', r2Key: key }
    app.sent.push(waiting)
    await remove(app, '/api/uploads/u1')
    await app.deliver()
    expect([ids(app), app.files]).toEqual([[], {}])
    app.files[key] = file
    app.kv.set('upload:u1', JSON.stringify({ status: 'processing', fileName: 'conversations.json' }))
    app.sent.push(waiting)
    await app.deliver()
    expect([ids(app), app.files, app.kv.has('upload:u1')]).toEqual([[], {}, false])
    await expectClean(app)
  })

  it.each(['missing', 'everything', '%2e%2e', 'u1%2Fconversations.json'])('does not know the upload %s', async (id) => {
    const app = deployment()
    await app.upload([secret('a', 'zebra')])
    await removeEverything(app)
    await app.deliver()
    app.store([secret('a', 'zebra')])
    expect((await remove(app, `/api/uploads/${id}`)).status).toBe(404)
    expect(Object.keys(app.files)).toHaveLength(1)
  })
})

describe('deleting everything', () => {
  const filled = async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra'), secret('b', 'zebra')])
    await app.upload([secret('c', 'zebra')])
    app.store('# zebra', 'zebra.md')
    app.kv.set('upload:broken', 'zebra')
    for (let n = 0; n < 60; n++) for (const prefix of ['processed', 'convmeta']) app.kv.set(`${prefix}:zebra${n}`, '1') // The records are gone
    app.all("INSERT INTO imported_uploads VALUES ('u1')")
    for (let n = 0; n < 60; n++) oldRecord(app, `old${n}`, 'gone', 'human: zebra')
    await remove(app, '/api/conversations/c')
    return app
  }

  it('needs the words, and an admin key', async () => {
    const app = await filled()
    for (const body of [{}, [], { confirm: true }, { confirm: 'yes' }]) expect((await app.call('/api/admin/delete-everything', body, ADMIN_KEY)).status).toBe(400)
    for (const key of [READ_KEY, INGEST_KEY]) expect((await app.call('/api/admin/delete-everything', { confirm: 'delete everything' }, key)).status).toBe(403)
    expect(ids(app)).toEqual(['a', 'b'])
  })

  it('leaves nothing but notebooks, the files they use and the keys', async () => {
    const app = await filled()
    await app.upload('# Wiki', 'wiki.md')
    notebookWith(app, 'uploads/u4/wiki.md')
    const { status, body } = await removeEverything(app)
    expect(status).toBe(202)
    expect(body).toMatchObject({ conversations: 2, kept: { notebooks: 1, files: 1 } })
    expect((await app.call('/api/conversations')).body.conversations).toEqual([])
    await app.deliver()
    expect(everywhere(app)).not.toMatch(/zebra|old\d/)
    expect(app.files).toEqual({ 'uploads/u4/wiki.md': '# Wiki' })
    expect([...app.kv.keys()].filter((key) => !SHOWN.some((prefix) => key.startsWith(prefix))).sort()).toEqual(['conv:chunk', 'upload:u4'])
    expect(app.vectors.map((v) => v.id)).toEqual(['chunk'])
    expect(app.conversationVectors.size).toBe(0)
    for (const table of ['deleted_conversations', 'imported_uploads', 'reindex_files']) expect(app.all(`SELECT * FROM ${table}`), table).toEqual([])
    expect((await app.call('/api/reindex')).body).toMatchObject({ phase: 'not_started', problem: null })
    await expectClean(app)
  })

  it('lets the same conversations be imported again afterwards, also while it still works', async () => {
    for (const finishFirst of [true, false]) {
      const app = await filled()
      await removeEverything(app)
      if (finishFirst) await app.deliver()
      const waiting = app.sent.splice(0)
      await app.upload([secret('a', 'otter'), secret('c', 'otter')], undefined, LATER)
      app.sent.push(...waiting)
      await app.deliver()
      expect(ids(app)).toEqual(['a', 'c'])
      expect(app.find('otter')).toHaveLength(4)
      expect([...app.kv.keys()].filter((key) => key.startsWith('upload:'))).toEqual(['upload:u4'])
      expect(everywhere(app)).not.toContain('zebra')
      await expectClean(app)
      expect((await reindex(app)).files).toMatchObject({ imported: 1, failed: 0 })
      expect(ids(app)).toEqual(['a', 'c'])
    }
  })

  it('keeps a conversation from a new upload that a running import had just stored too', async () => {
    const app = deployment()
    const file = [secret('a', 'zebra')]
    const { uploadId, key } = app.store(file)
    const { batch } = app.env.DB!
    app.env.DB!.batch = (async (statements: D1PreparedStatement[]) => {
      app.env.DB!.batch = batch
      await removeEverything(app)
      return batch.call(app.env.DB!, statements)
    }) as typeof batch
    app.sent.push({ uploadId, r2Key: key })
    await app.deliver(1)
    expect(ids(app)).toEqual([])
    const waiting = app.sent.splice(0)
    await app.upload(file, undefined, LATER)
    app.sent.push(...waiting)
    await app.deliver()
    expect(ids(app)).toEqual(['a'])
    expect(Object.keys(app.files)).toEqual(['uploads/u2/conversations.json'])
    await expectClean(app)
  })

  it('does not import a file again that was kept for a notebook', async () => {
    const app = deployment()
    const { status } = await app.upload([secret('a', 'zebra')])
    expect(status.status).toBe('completed')
    notebookWith(app, 'uploads/u1/conversations.json')
    app.sent.push({ uploadId: 'u1', r2Key: 'uploads/u1/conversations.json' })
    await removeEverything(app)
    await app.deliver()
    // A message from before that the queue delivers late.
    app.kv.set('upload:u1', JSON.stringify({ status: 'processing', fileName: 'conversations.json' }))
    app.sent.push({ uploadId: 'u1', r2Key: 'uploads/u1/conversations.json' })
    await app.deliver()
    expect(ids(app)).toEqual([])
    await reindex(app)
    expect(Object.keys(app.files)).toHaveLength(1)
    expect(ids(app)).toEqual([])
    await expectClean(app)
  })

  it('includes the file of an upload that was being deleted while a notebook uses it', async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra')])
    notebookWith(app, 'uploads/u1/conversations.json')
    await reindex(app)
    oldRecord(app, 'made-up', 'u1')
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60_000 })
    await remove(app, '/api/uploads/u1')
    vi.useRealTimers()
    await removeEverything(app)
    await app.deliver()
    expect(app.files).toEqual({})
    // The list of deleted conversations is empty again.
    await app.upload([secret('a', 'otter'), secret('made-up', 'otter')], undefined, LATER)
    expect(ids(app)).toEqual(['a', 'made-up'])
  })

  it('imports no old record that KV still shows for a while after it was deleted', async () => {
    const app = await filled()
    await removeEverything(app)
    await app.deliver()
    oldRecord(app, 'old1', 'gone', 'human: zebra')
    expect((await app.call('/api/reindex')).body.problem).toBeNull()
    expect(await reindex(app)).toMatchObject({ phase: 'finished', copied_records: 0 })
    expect(ids(app)).toEqual([])
  })

  it('stops a reindex that is running', async () => {
    const app = deployment()
    for (let n = 0; n < 25; n++) app.store([secret(`c${n}`, 'zebra')])
    await app.call('/api/admin/reindex', {}, ADMIN_KEY)
    await app.deliver(2)
    await removeEverything(app)
    await app.deliver()
    expect([ids(app), app.files]).toEqual([[], {}])
    expect(app.all('SELECT * FROM reindex')).toEqual([]) // An error in it can have a file name
    await expectClean(app)
  })

  it('imports a large upload that was started before, and completed after the request', async () => {
    const app = await filled()
    await removeEverything(app)
    const { uploadId, key } = app.store([secret('late', 'otter')], undefined, LATER)
    app.kv.set(`upload:${uploadId}`, JSON.stringify({ status: 'processing', r2Key: key, fileName: 'conversations.json', createdAt: '2026-01-01T00:00:00Z' }))
    app.sent.push({ uploadId, r2Key: key })
    // This one was started after the request, and has no file yet.
    app.kv.set('upload:new', JSON.stringify({ status: 'uploading', r2Key: 'uploads/new/c.json', createdAt: '2100-01-01T00:00:00Z' }))
    await app.deliver()
    expect(app.kv.has('upload:new')).toBe(true)
    expect(ids(app)).toEqual(['late'])
    expect(JSON.parse(app.kv.get(`upload:${uploadId}`)!)).toMatchObject({ status: 'completed' })
    await expectClean(app)
  })

  it('ends with an empty list of deleted conversations, also when an upload was just being deleted', async () => {
    const app = await filled()
    await reindex(app)
    oldRecord(app, 'made-up', 'u1')
    await remove(app, '/api/uploads/u1')
    const { get } = app.env.KV
    app.env.KV.get = (async (key: string) => {
      const value = await get(key)
      if (key === 'conv:made-up') {
        app.env.KV.get = get
        await removeEverything(app)
      }
      return value
    }) as typeof get
    await app.deliver()
    for (const table of ['deleted_conversations', 'deleted_with_upload']) expect(app.all(`SELECT * FROM ${table}`), table).toEqual([])
    await expectClean(app)
  })

  it('begins again when it is asked for again while it works', async () => {
    const app = await filled()
    const { list } = app.env.KV
    app.env.KV.list = (async (options: KVNamespaceListOptions) => {
      if (options.prefix === 'processed:') {
        app.env.KV.list = list
        app.store([secret('late', 'zebra')], undefined, 1000)
        vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2032, 0, 1) })
        await removeEverything(app)
      }
      return list(options)
    }) as typeof list
    await removeEverything(app)
    await app.deliver()
    expect(app.files).toEqual({})
  })
})

describe('when something fails, or happens at the same time', () => {
  const prepare = async () => {
    const app = deployment()
    await app.upload([secret('a', 'zebra'), secret('b', 'otter')])
    await app.upload([secret('c', 'heron')])
    oldRecord(app, 'a', 'u1')
    oldRecord(app, 'made-up', 'u1')
    oldRecord(app, 'c', 'u2')
    await reindex(app)
    return app
  }
  const deletions: Array<[string, (app: App) => Promise<{ status: number }>, string[]]> = [
    ['one conversation', (app) => remove(app, '/api/conversations/a'), ['b', 'c']],
    ['an upload', (app) => remove(app, '/api/uploads/u1'), ['c']],
    ['everything', removeEverything, []],
  ]
  /** Let the nth call to any service fail, or end the run there. Returns how to count the calls. */
  const failAt = (app: App, at: number, how: string) => {
    let calls = 0
    let dead = false
    const never = new Promise<never>(() => {})
    const statement = { bind: () => statement, first: () => never, all: () => never, run: () => never }
    const wrap = <T extends object>(target: T, ...methods: Array<keyof T>) => {
      for (const method of methods) {
        const original = target[method] as (...args: unknown[]) => unknown
        target[method] = ((...args: unknown[]) => {
          if (typeof args[0] === 'string' && /^(apikey|keyused|flowlog|ratelimit)/.test(args[0])) return original.apply(target, args)
          if (++calls === at) {
            if (how === 'fails') return method === 'prepare' ? failing : Promise.reject(new Error('connection lost'))
            dead = true
            void app.kill()
          }
          if (dead) return method === 'prepare' ? statement : never
          return original.apply(target, args)
        }) as T[keyof T]
      }
    }
    const lost = async () => { throw new Error('connection lost') }
    const failing = { bind: () => failing, first: lost, all: lost, run: lost }
    wrap(app.env.DB!, 'prepare', 'batch')
    wrap(app.env.KV, 'get', 'delete', 'list')
    wrap(app.env.UPLOADS_BUCKET, 'list', 'delete')
    wrap(app.env.CONVERSATION_INDEX, 'deleteByIds')
    wrap(app.env.VECTORIZE, 'deleteByIds')
    wrap(app.env.INGESTION_QUEUE, 'send')
    return { reached: () => calls >= at, revive: () => void (dead = false) }
  }

  it.each(deletions.flatMap(([name, run, rest]) => ['fails', 'kills the Worker'].map((how) => [name, how, run, rest] as const)))(
    'ends the same for %s after any call %s',
    async (_, how, run, rest) => {
      const clean = await prepare()
      await run(clean)
      await clean.deliver()
      let failures = 0
      for (let at = 1; ; at++) {
        const app = await prepare()
        // The request itself is only made to fail, because its client can send it again.
        const fault = how === 'fails' ? failAt(app, at, how) : undefined
        for (let tries = 0; (await run(app)).status !== 202; tries++) expect(tries, `call ${at}`).toBeLessThan(2)
        const kill = fault ?? failAt(app, at, how)
        await app.deliver(Infinity, kill.revive)
        if (!kill.reached()) break
        failures++
        expect(ids(app), `call ${at}`).toEqual(rest)
        expect(withoutTimes(everywhere(app)), `call ${at}`).toBe(withoutTimes(everywhere(clean)))
        await expectClean(app)
      }
      expect(failures).toBeGreaterThan(15)
    },
    60_000
  )

  it('keeps out what an import stores while the request is made', async () => {
    for (const [name, run, rest] of deletions) {
      // The request comes in before each D1 call of the import, in turn.
      for (let at = 1; ; at++) {
        const app = deployment()
        await app.upload([secret('a', 'zebra'), secret('b', 'otter')])
        await app.upload([secret('c', 'heron')])
        const second = name === 'an upload' ? 'u1' : 'u3'
        const { key } = name === 'an upload' ? { key: 'uploads/u1/conversations.json' } : app.store([secret('a', 'zebra', 9), secret('b', 'otter', 9)])
        if (name === 'an upload') {
          app.files[key] = JSON.stringify([secret('a', 'zebra', 9), secret('b', 'otter', 9), secret('new', 'zebra')])
          app.kv.set('upload:u1', JSON.stringify({ status: 'processing', fileName: 'conversations.json' }))
        }
        let calls = 0
        const db = app.env.DB!
        const originals = { prepare: db.prepare, batch: db.batch }
        const { upsert } = app.index
        let requested = false
        let hidden = 0
        const request = async () => {
          if (requested || ++calls !== at) return
          requested = true
          const { status, body } = (await run(app)) as { status: number; body: { conversations: number } }
          expect(status).toBe(202)
          hidden = body.conversations
        }
        db.batch = (async (statements: D1PreparedStatement[]) => {
          await request()
          return originals.batch.call(db, statements)
        }) as typeof db.batch
        app.index.upsert = async (vectors) => {
          await request()
          return upsert(vectors)
        }
        const { deleteByIds } = app.index
        app.index.deleteByIds = async (keys) => {
          await request()
          return deleteByIds(keys)
        }
        app.sent.push({ uploadId: second, r2Key: key })
        // The clean-up cannot get anywhere at first, and still nothing may show again.
        const deleteFromKv = app.env.KV.delete
        app.env.KV.delete = async () => { throw new Error('KV DELETE failed: daily limit') }
        await app.deliver(8)
        if (requested) {
          const shown = (await app.call('/api/conversations')).body.conversations.map((c: { id: string }) => c.id).sort()
          expect(shown, `${name}, during call ${at}`).toEqual(rest)
        }
        app.env.KV.delete = deleteFromKv
        await app.deliver()
        if (!requested) {
          expect(at, name).toBeGreaterThan(3)
          break
        }
        expect(ids(app), `${name}, call ${at}`).toEqual(rest)
        // Only one that was deleted by itself stays deleted. Of an upload, exactly those that the reply counted are gone.
        expect(app.all('SELECT * FROM deleted_conversations'), `${name}, call ${at}`).toHaveLength(name === 'one conversation' ? 1 : 0)
        expect(app.all('SELECT * FROM deleted_with_upload'), `${name}, call ${at}`).toHaveLength(name === 'an upload' ? hidden : 0)
        expect(JSON.stringify(app.state()), `${name}, call ${at}`).not.toContain('zebra')
        await expectClean(app)
      }
    }
  })

  it('says what is wrong, and tries again later with less at a time', async () => {
    const app = await prepare()
    const { deleteByIds } = app.index
    app.index.deleteByIds = async () => { throw new Error('VECTOR_DELETE_ERROR') }
    await remove(app, '/api/conversations/a')
    app.delays.length = 0
    expect(await app.deliver(6)).toEqual({ messages: 6, deliveries: 6 })
    expect(app.delays).toEqual(Array(6).fill(300))
    expect(await left(app)).toMatchObject({ finished: false, conversations_left: 1, problem: expect.stringContaining('VECTOR_DELETE_ERROR') })
    app.index.deleteByIds = deleteByIds
    await app.deliver()
    await expectClean(app)
  })

  it.each(['is killed', 'fails'])('has one retry waiting, however often it is asked for again while each run %s', async (how) => {
    const app = await prepare()
    const { deleteByIds } = app.index
    app.index.deleteByIds = async () => (how === 'fails' ? Promise.reject(new Error('daily limit')) : app.kill())
    for (let request = 0; request < 5; request++) {
      await remove(app, '/api/conversations/a')
      await app.deliver(3)
    }
    // Every run that gets this far tries to delete vectors. Only one of the messages may do that.
    let tries = 0
    app.index.deleteByIds = async () => {
      tries++
      throw new Error('daily limit')
    }
    await app.deliver(app.sent.length)
    expect(app.sent).toHaveLength(1)
    expect(tries).toBe(1)
    app.index.deleteByIds = deleteByIds
    await app.deliver()
    await expectClean(app)
  })

  it('keeps the retry that is waiting when the queue takes no newer one', async () => {
    const app = await prepare()
    const { deleteByIds } = app.index
    app.index.deleteByIds = async () => { throw new Error('daily limit') }
    await remove(app, '/api/conversations/a')
    await app.deliver(1)
    const waiting = app.sent.splice(0)
    expect(waiting).toHaveLength(1)
    await remove(app, '/api/conversations/a')
    const { send } = app.env.INGESTION_QUEUE
    app.env.INGESTION_QUEUE.send = async () => { throw new Error('Queue send failed') }
    await app.deliver()
    expect(app.deadLetters.splice(0)).toHaveLength(1)
    app.env.INGESTION_QUEUE.send = send
    app.index.deleteByIds = deleteByIds
    app.sent.push(...waiting)
    await app.deliver()
    await expectClean(app)
  })

  it('still tries again when D1 cannot remember which retry is the newest', async () => {
    const app = await prepare()
    await remove(app, '/api/conversations/a')
    const { batch, prepare: prepareSql } = app.env.DB!
    app.env.DB!.prepare = (() => { throw new Error('D1 is down') }) as typeof prepareSql
    app.env.DB!.batch = async () => { throw new Error('D1 is down') }
    for (let round = 0; round < 6; round++) {
      await app.deliver(app.sent.length)
      expect(app.sent, `round ${round}`).toHaveLength(1) // Not one more each time
    }
    expect(app.deadLetters).toEqual([])
    Object.assign(app.env.DB!, { prepare: prepareSql, batch })
    await app.deliver()
    await expectClean(app)
  })

  it.each(['is killed', 'fails'])('gets past a run that %s whenever it does more than one conversation at once', async (how) => {
    const app = deployment()
    await app.upload(['a', 'b', 'c', 'd'].map((id) => secret(id, 'zebra')))
    const { deleteByIds } = app.index
    app.index.deleteByIds = async (keys) => (new Set(keys.map((key) => key.split(':')[0])).size === 1 ? deleteByIds(keys) : how === 'fails' ? Promise.reject(new Error('too much')) : app.kill())
    await remove(app, '/api/uploads/u1')
    await app.deliver(200)
    await expectClean(app)
  })

  it('stays within the calls and queries of one run on the free plan', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 300 }, (_, n) => secret(`c${n}`, 'zebra')))
    for (let n = 0; n < 400; n++) oldRecord(app, `old${n}`, 'u1')
    await reindex(app)
    app.db.calls.queries = 0
    await remove(app, '/api/uploads/u1')
    app.db.calls.limit = 50
    const problems = vi.spyOn(console, 'error')
    const { messages, deliveries } = await app.deliver(Infinity, () => void (app.db.calls.queries = 0))
    app.db.calls.limit = Infinity
    expect(problems.mock.calls).toEqual([]) // Over a limit, it would try again with less
    expect(deliveries).toBe(messages)
    expect([ids(app), app.vectors, app.files]).toEqual([[], [], {}])
    await expectClean(app)
  })

  it('needs an admin key to see what is left', async () => {
    const app = deployment()
    for (const key of [READ_KEY, INGEST_KEY]) expect((await app.call('/api/admin/deletions', undefined, key)).status).toBe(403)
  })
})

it('knows after the migration which files an earlier reindex imported completely', async () => {
  const app = deployment()
  app.store([secret('a', 'zebra')])
  app.store([secret('b', 'zebra'), { odd: true }])
  await reindex(app)
  app.all('DELETE FROM imported_uploads')
  app.all(/^INSERT INTO imported_uploads.*;$/m.exec(migration)![0])
  expect(app.all('SELECT * FROM imported_uploads')).toEqual([{ upload_id: 'u1' }])
})

it('does not bring back conversations of a completely imported file that is gone from R2', async () => {
  const app = deployment()
  const { key } = app.store([{ ...secret('', 'zebra'), uuid: undefined }])
  oldRecord(app, 'made-up-id', 'u1')
  await reindex(app)
  expect(ids(app)).toHaveLength(1)
  delete app.files[key]
  expect((await reindex(app)).copied_records).toBe(0)
  expect(ids(app)).toHaveLength(1)
})
