import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chat, deployment, turns } from './deployment'
import { ADMIN_KEY, INGEST_KEY, READ_KEY } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

type App = ReturnType<typeof deployment>
const PATH = '/api/admin/reindex'
const start = (app: App) => app.call(PATH, {}, ADMIN_KEY)
const status = async (app: App) => (await app.call(PATH, undefined, ADMIN_KEY)).body
const reindex = async (app: App) => {
  expect((await start(app)).status).toBe(202)
  await app.deliver()
  return status(app)
}
/** Same update time in every version, so only the upload time tells them apart. */
const version = (id: string, count: number) => chat(id, turns(count), 1)
const messagesOf = (app: App, id: string) => app.all('SELECT m.text FROM messages m JOIN conversations c ON c.key = m.conversation_key WHERE c.id = ?', id).length

/** What versions before v0.5 stored for a conversation. */
const oldRecord = (app: App, id: string, record: Record<string, unknown> = {}) => {
  const value = { id, title: `Chat ${id}`, text: `Title: Chat ${id}\n\nhuman: Old words of ${id}`, create_time: 1000, update_time: 9e9, source: 'claude', upload_id: 'gone', ...record }
  app.kv.set(`conv:${id}`, JSON.stringify(value))
  app.vectors.push({ id, score: 0.9, metadata: {} })
}

const addSource = (app: App, key: string, type: string) => {
  app.all(`INSERT INTO notebooks (id, workspace_id, title, type, instructions, created_at, updated_at) VALUES ('n', 'w', 'N', 'dev_docs', '', '', '')`)
  app.all(`INSERT INTO sources (id, workspace_id, notebook_id, title, type, r2_object_key, content_hash, status, created_at) VALUES ('s', 'w', 'n', 'S', ?, ?, '', 'indexed', '')`, type, key)
}

describe('importing the stored uploads again', () => {
  it('imports every file, and says what it left out', async () => {
    const app = deployment()
    app.store([chat('a', turns(2))])
    app.store('# Notes for a notebook', 'notes.md')
    app.store([chat('b', turns(1)), { odd: true }])
    app.store([chat('c', turns(1))].map((c) => JSON.stringify(c)).join('\n'), 'threads.ndjson')
    app.store('[]')
    const result = await reindex(app)
    expect(result).toMatchObject({
      phase: 'finished', problem: null, indexed: 3, copied_records: 0,
      files: { pending: 0, imported: 2, partial: 1, no_conversations: 2, failed: 0 },
      incomplete_files: [{ file: 'uploads/u3/conversations.json', status: 'partial' }],
    })
    expect(app.state().conversations.map((c) => [c.id, c.ready]).sort()).toEqual([['a', 1], ['b', 1], ['c', 1]])
    app.checkIndex()
  })

  it('does not treat a damaged file as imported', async () => {
    const app = deployment()
    const whole = JSON.stringify([chat('a', turns(1)), chat('b', turns(1))])
    app.store(whole.slice(0, -30))
    app.store(JSON.stringify([chat('c', turns(1))]).slice(0, -30))
    for (const [id, upload_id] of [['b', 'u1'], ['c', 'u2']]) oldRecord(app, id, { upload_id })
    expect(await reindex(app)).toMatchObject({
      files: { imported: 0, partial: 1, no_conversations: 0, failed: 1 }, copied_records: 2,
      incomplete_files: [{ file: 'uploads/u2/conversations.json', error: expect.stringContaining('could be read') }, { file: 'uploads/u1/conversations.json' }],
    })
  })

  it.each([['chat_export', 'failed'], ['markdown', 'no_conversations']])('calls a damaged file that a notebook uses as %s %s', async (type, outcome) => {
    const app = deployment()
    addSource(app, app.store('[{"uuid": "a", "chat_mess').key, type)
    expect((await reindex(app)).files).toMatchObject({ failed: 0, no_conversations: 0, [outcome]: 1 })
  })

  it.each(['[a link](https://example.test) and more', '{{ template }}', '[1] a footnote', [chat('a', turns(1))]])('does not call the notebook file %j damaged', async (text) => {
    const app = deployment()
    addSource(app, app.store(text, 'notes.md').key, 'markdown')
    expect(await reindex(app)).toMatchObject({ files: typeof text === 'string' ? { no_conversations: 1, failed: 0 } : { imported: 1 }, incomplete_files: [] })
  })

  it.each([[[1, 2, 3]], [[1, 3, 2]], [[2, 1, 3]], [[2, 3, 1]], [[3, 1, 2]], [[3, 2, 1]]])(
    'ends with the last upload when a conversation changed back, with files named in order %j',
    async (order) => {
      const app = deployment()
      // Upload 1 and 3 are the same version, so an import in the order 1, 3, 2 would end with 2.
      for (const n of order) app.store([version('a', n === 2 ? 5 : 2)], undefined, n)
      await reindex(app)
      expect(messagesOf(app, 'a')).toBe(4)
    }
  )

  it('ends with the newest version after any history of uploads', async () => {
    let seed = 1
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
    for (let history = 0; history < 80; history++) {
      const app = deployment()
      const files = Array.from({ length: 2 + random(4) }, (_, n) => ({ size: 1 + random(2), day: 1 + random(2), order: n + 1 }))
      // Some were imported before the reindex, in any order.
      for (const file of [...files].sort(() => random(3) - 1)) {
        if (random(2)) await app.upload([chat('a', turns(file.size), file.day)], undefined, file.order)
        else app.store([chat('a', turns(file.size), file.day)], undefined, file.order)
      }
      await reindex(app)
      const newest = files.reduce((a, b) => (b.day >= a.day ? b : a))
      expect(messagesOf(app, 'a'), JSON.stringify(files)).toBe(2 * newest.size)
    }
  }, 20_000)

  it('includes files uploaded while it runs, in their place', async () => {
    const app = deployment()
    app.store([version('a', 2)])
    app.store([version('a', 5)])
    await start(app)
    await app.deliver(0)
    const [reindexMessage] = app.sent.splice(0)
    // The third upload is imported first. It has the version of the first one.
    await app.upload([version('a', 2)])
    expect(messagesOf(app, 'a')).toBe(4)
    app.sent.push(reindexMessage)
    await app.deliver()
    expect(messagesOf(app, 'a')).toBe(4)
    expect((await status(app)).files.imported).toBe(3)
  })

  it('finds a file that was uploaded after the list was made', async () => {
    const app = deployment()
    for (let n = 0; n < 12; n++) app.store([chat(`a${n}`, turns(1))])
    await start(app)
    await app.deliver(1)
    expect((await status(app)).phase).toBe('files')
    app.store([chat('late', turns(1))])
    await app.deliver()
    expect((await status(app)).files.imported).toBe(13)
    expect(messagesOf(app, 'late')).toBe(2)
  })

  it('writes no conversation and embeds nothing the second time', async () => {
    const app = deployment()
    app.store([chat('a', turns(3))])
    app.store([chat('a', turns(4), 2), chat('b', turns(1))])
    oldRecord(app, 'c')
    await reindex(app)
    const [before, embedded] = [app.state(), app.embedded.length]
    // Any write to these tables fails from here on.
    for (const table of ['conversations', 'messages', 'conversation_chunks', 'stale_vectors'])
      for (const change of ['INSERT', 'UPDATE', 'DELETE'])
        app.all(`CREATE TRIGGER no_${change}_${table} BEFORE ${change} ON ${table} BEGIN SELECT RAISE(FAIL, 'written'); END`)
    expect(await reindex(app)).toMatchObject({ phase: 'finished', files: { imported: 2, failed: 0 } })
    expect(app.state()).toEqual(before)
    expect(app.embedded).toHaveLength(embedded)
  })

  it('continues a long file in the next message, and other uploads get their turn', async () => {
    const app = deployment()
    const many = Array.from({ length: 1050 }, (_, n) => chat(`m${n}`, turns(1)))
    app.store(many)
    await start(app)
    await app.deliver(1)
    expect(await status(app)).toMatchObject({ phase: 'files', indexed: 900 })
    expect(app.sent).toHaveLength(1)
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', indexed: 1050 })
    expect(app.state().conversations).toHaveLength(1050)
  })
})

describe('when something fails', () => {
  it.each(['fails', 'kills the Worker'])('ends the same after any database or queue call %s', async (how) => {
    const prepare = () => {
      const app = deployment()
      app.store([chat('a', turns(5))])
      for (let n = 0; n < 9; n++) app.store('# Notes', 'notes.md') // More than one message can do
      app.store([chat('a', turns(2), 2), chat('b', turns(3))])
      oldRecord(app, 'old')
      return app
    }
    const clean = prepare()
    await reindex(clean)
    let crashes = 0
    for (let at = 1; ; at++) {
      const app = prepare()
      await start(app)
      let calls = 0
      let dead = false
      const never = new Promise<never>(() => {})
      const statement = { bind: () => statement, first: () => never, all: () => never, run: () => never }
      const failOnce = <T extends object>(target: T, method: keyof T) => {
        const original = target[method] as (...args: unknown[]) => unknown
        target[method] = ((...args: unknown[]) => {
          if (++calls === at) {
            if (how === 'fails') throw new Error('connection lost')
            dead = true
            void app.kill()
          }
          if (dead) return method === 'prepare' ? statement : never
          return original.apply(target, args)
        }) as T[keyof T]
      }
      failOnce(app.env.DB!, 'prepare')
      failOnce(app.env.DB!, 'batch')
      failOnce(app.env.INGESTION_QUEUE, 'send')
      failOnce(app.env.UPLOADS_BUCKET, 'list')
      failOnce(app.env.KV, 'list')
      await app.deliver(Infinity, () => void (dead = false))
      if (calls < at) break
      crashes++
      expect(await status(app), `call ${at}`).toMatchObject({ phase: 'finished', problem: null, last_error: null })
      expect((await status(app)).files, `call ${at}`).toEqual({ pending: 0, imported: 2, partial: 0, no_conversations: 9, failed: 0 })
      expect(app.state(), `call ${at}`).toEqual(clean.state())
      expect(app.deadLetters, `call ${at}`).toEqual([])
    }
    expect(crashes).toBeGreaterThan(80)
  }, 60_000)

  it('marks a file that fails three times as failed, and goes on', async () => {
    const app = deployment()
    app.failUpserts.push(1, 2, 3)
    app.store([chat('a', turns(1))])
    app.store([chat('b', turns(1))])
    await start(app)
    await app.deliver(1)
    expect(await status(app)).toMatchObject({ phase: 'files', last_error: expect.stringContaining('VECTOR_UPSERT_ERROR') })
    await app.deliver()
    expect(await status(app)).toMatchObject({
      phase: 'finished', problem: null, files: { imported: 1, failed: 1 },
      incomplete_files: [{ file: 'uploads/u1/conversations.json', status: 'failed', error: expect.stringContaining('VECTOR_UPSERT_ERROR') }],
    })
    expect(app.delays.filter((seconds) => seconds > 0)).toEqual([30, 600, 1])
    // Starting again tries the failed file again.
    expect((await reindex(app)).files).toMatchObject({ imported: 2, failed: 0 })
  })

  it('goes on after files that kill the Worker every time', async () => {
    const app = deployment()
    const once = app.store([chat('a', turns(1))]).key
    const always = [app.store([chat('b', turns(1))]).key, app.store([chat('c', turns(1))]).key]
    app.store([chat('d', turns(1))])
    let kills = 0
    const { get } = app.env.UPLOADS_BUCKET
    app.env.UPLOADS_BUCKET.get = (async (name: string) =>
      always.includes(name) || (name === once && kills++ === 0) ? app.kill() : get(name)) as typeof get
    expect(await reindex(app)).toMatchObject({
      phase: 'finished', files: { imported: 2, failed: 2 },
      incomplete_files: always.map((file) => ({ file, error: expect.stringContaining('cut short') })),
    })
    expect(app.deadLetters).toEqual([])
  })

  it('finds out which part of a long file kills the Worker, and keeps the rest', async () => {
    const app = deployment()
    app.store(Array.from({ length: 250 }, (_, n) => chat(`m${n}`, [[`Question ${n}.`, 'Yes.']])))
    app.store([chat('z', turns(1))])
    const { run } = app.env.AI
    app.env.AI.run = (async (model: string, input: { input: string[] }) =>
      input.input.some((text) => text.includes('Question 150.')) ? app.kill() : run.call(app.env.AI, model as never, input as never)) as unknown as Ai['run']
    expect(await reindex(app)).toMatchObject({ phase: 'finished', files: { imported: 1, failed: 1 }, indexed: 101 })
    expect(app.deadLetters).toEqual([])
  })

  it('keeps trying, and says why it waits, when no file or record is to blame', async () => {
    const app = deployment()
    app.store([chat('a', turns(1))])
    const { list } = app.env.UPLOADS_BUCKET
    app.env.UPLOADS_BUCKET.list = app.kill
    await start(app)
    await app.deliver(6)
    expect((await app.call('/api/reindex')).body).toMatchObject({ phase: 'listing', problem: expect.stringContaining('cut short') })
    expect(app.delays.slice(1)).toEqual(Array(6).fill(300))
    app.env.UPLOADS_BUCKET.list = list
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', problem: null, files: { imported: 1 } })
    expect(app.deadLetters).toEqual([])
  })

  it('says why it waits while files cannot be listed, for as long as that lasts', async () => {
    const app = deployment()
    app.store([chat('a', turns(1))])
    const list = app.env.UPLOADS_BUCKET.list
    app.env.UPLOADS_BUCKET.list = async () => { throw new Error('list: internal error (10001)') }
    await start(app)
    expect(await app.deliver(8)).toEqual({ messages: 8, deliveries: 8 })
    expect((await app.call('/api/reindex')).body).toMatchObject({ phase: 'listing', problem: expect.stringContaining('tries again') })
    expect((await status(app)).last_error).toContain('10001')
    app.env.UPLOADS_BUCKET.list = list
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', problem: null, files: { imported: 1 } })
  })

  it('leaves out only the old record that keeps failing, and names it', async () => {
    const app = deployment()
    for (const id of ['a', 'b', 'c']) oldRecord(app, id)
    const run = app.env.AI.run
    app.env.AI.run = (async (model: string, input: { input: string[] }) => {
      if (input.input.some((text) => text.includes('Old words of b'))) throw new Error('5006: bad input')
      return run.call(app.env.AI, model as never, input as never)
    }) as unknown as Ai['run']
    await start(app)
    await app.deliver(1)
    expect(await status(app)).toMatchObject({ phase: 'records', problem: expect.stringContaining('embedding model') })
    await app.deliver()
    expect(await status(app)).toMatchObject({
      phase: 'finished', copied_records: 2, files: { failed: 1 },
      incomplete_files: [{ file: 'conv:b', status: 'failed', error: expect.stringContaining('embedding model') }],
    })
    expect((await app.call(`${PATH}/cleanup`, {}, ADMIN_KEY)).body).toMatchObject({ deleted: 2, kept: 1 })
    app.env.AI.run = run
    expect(await reindex(app)).toMatchObject({ copied_records: 3, files: { failed: 0 } })
  })

  it('blames no record for a passing failure or a used-up allowance', async () => {
    const app = deployment()
    for (let n = 10; n < 70; n++) oldRecord(app, `r${n}`) // Two pages
    const { run } = app.env.AI
    const quota = '4006: daily allocation used up'
    // r10 always fails.
    const once: Array<[id: string, error: string]> = [['r11', quota], ['r11', quota], ['r11', quota], ['r65', '5006: hiccup']]
    app.env.AI.run = (async (model: string, input: { input: string[] }) => {
      const has = (id: string) => input.input.some((text) => text.includes(`Old words of ${id}`))
      if (once.length > 0 && has(once[0][0])) throw new Error(once.shift()![1])
      if (has('r10')) throw new Error('5006: bad input')
      if (input.input.length === 1 && has('r12') && singles++ < 3) throw new Error(quota)
      return run.call(app.env.AI, model as never, input as never)
    }) as unknown as Ai['run']
    let singles = 0
    expect(await reindex(app)).toMatchObject({ copied_records: 59, incomplete_files: [{ file: 'conv:r10' }], files: { failed: 1 } })
    // Three waits, two tries of the first page, two of r10 alone, three waits for r12 alone, one try of the second page.
    expect(app.delays.filter((seconds) => seconds > 0)).toEqual([3600, 3600, 3600, 30, 600, 30, 600, 3600, 3600, 3600, 30])
  })

  it('copies every old record one by one within the 50 queries of the free plan', async () => {
    const app = deployment()
    for (let n = 10; n < 40; n++) oldRecord(app, `r${n}`, { upload_id: `gone-${n}` })
    app.db.calls.limit = 50
    await start(app)
    await app.deliver(Infinity, () => void (app.db.calls.queries = 0))
    app.db.calls.limit = Infinity
    expect(await status(app)).toMatchObject({ phase: 'finished', copied_records: 30, files: { failed: 0 }, incomplete_files: [] })
    // The whole page is too much, twice. After that, no run reaches the limit. Such a run cannot store that
    // it is done either, so it is delivered again and sends a second message (300), which is ignored.
    expect(app.delays.filter((seconds) => seconds > 0)).toEqual([30, 300, 600, 300])
    expect(app.deadLetters).toEqual([])
  })

  it('tries a record again before giving up on it, and once more after a new start', async () => {
    const app = deployment()
    for (const id of ['a', 'b']) oldRecord(app, id)
    // Two tries of the page, then b fails twice on its own.
    app.failUpserts.push(1, 2, 4, 5)
    expect(await reindex(app)).toMatchObject({ copied_records: 2, files: { failed: 0 } })

    const other = deployment()
    for (const id of ['a', 'b']) oldRecord(other, id)
    other.failUpserts.push(1, 2, 4)
    await start(other)
    await other.deliver(3)
    expect(await status(other)).toMatchObject({ phase: 'records', copied_records: 1 })
    expect(await reindex(other)).toMatchObject({ copied_records: 2, files: { failed: 0 } })
  })

  it('goes on after old records that kill the Worker every time', async () => {
    const app = deployment()
    for (const id of ['a', 'b', 'c', 'd']) oldRecord(app, id)
    const { run } = app.env.AI
    app.env.AI.run = (async (model: string, input: { input: string[] }) =>
      input.input.some((text) => /Old words of [bc]/.test(text)) ? app.kill() : run.call(app.env.AI, model as never, input as never)) as unknown as Ai['run']
    expect(await reindex(app)).toMatchObject({
      phase: 'finished', copied_records: 2, files: { failed: 2 },
      incomplete_files: ['conv:b', 'conv:c'].map((file) => ({ file, error: expect.stringContaining('cut short') })),
    })
    expect(app.deadLetters).toEqual([])
  })

  it('no longer lists a record as failed once its conversation is stored in another way', async () => {
    const app = deployment()
    for (const id of ['a', 'b']) oldRecord(app, id)
    app.failUpserts.push(1, 2, 4) // The page twice, then b on its own
    await start(app)
    await app.deliver(3)
    expect((await status(app)).incomplete_files).toMatchObject([{ file: 'conv:b' }])
    const waiting = app.sent.splice(0)
    await app.upload([chat('b', turns(1))])
    app.sent.push(...waiting)
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', files: { imported: 0, failed: 0 }, incomplete_files: [] })
    expect(messagesOf(app, 'b')).toBe(2)
  })

  it('gives a file three new tries after each part that was imported', async () => {
    const app = deployment()
    app.store(Array.from({ length: 1050 }, (_, n) => chat(`m${n}`, turns(1))))
    // Twice in the first part, then twice in the second one.
    app.failUpserts.push(1, 2)
    await start(app)
    await app.deliver(3)
    const { indexed } = await status(app)
    expect(indexed).toBeGreaterThan(0)
    expect(indexed).toBeLessThan(1050)
    expect(app.all('SELECT starts FROM reindex_files')).toEqual([{ starts: 0 }])
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', indexed: 1050, files: { imported: 1 } })
  })

  it('says so when nothing has happened for hours', async () => {
    const app = deployment()
    app.store([chat('a', turns(1))])
    await start(app)
    expect((await status(app)).problem).toBeNull()
    app.all(`UPDATE reindex SET updated_at = '2026-01-01T00:00:00Z'`)
    expect((await app.call('/api/reindex')).body.problem).toContain('2026-01-01T00:00:00Z')
    await app.deliver()
    app.all(`UPDATE reindex SET updated_at = '2026-01-01T00:00:00Z'`)
    expect((await status(app)).problem).toBeNull() // It has finished
  })

  it('waits when the daily AI allowance is used up, without giving up on a file', async () => {
    const app = deployment({ aiError: '4006: you have used up your daily free allocation of 10,000 neurons' })
    app.store([chat('a', turns(1))])
    await start(app)
    await app.deliver(6)
    expect(await status(app)).toMatchObject({ phase: 'files', problem: expect.stringContaining('allowance'), files: { pending: 1, failed: 0 } })
    expect(app.delays.slice(1)).toEqual([3600, 3600, 3600, 3600, 3600, 3600])
    app.settings.aiError = undefined
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', problem: null, files: { imported: 1 } })
  })

  it('lists from the first page when started again, because the old cursor may not work', async () => {
    const app = deployment()
    for (let n = 0; n < 25; n++) app.store([chat(`a${n}`, turns(1))])
    await start(app)
    await app.deliver(1)
    expect((await status(app)).phase).toBe('listing')
    const list = app.env.UPLOADS_BUCKET.list.bind(app.env.UPLOADS_BUCKET)
    const cursors: Array<string | undefined> = []
    app.env.UPLOADS_BUCKET.list = (options) => {
      cursors.push(options?.cursor)
      return list(options)
    }
    await start(app)
    await app.deliver()
    expect(cursors[0]).toBeUndefined()
    expect((await status(app)).files.imported).toBe(25)
  })

  it('ignores a message that is delivered twice, or belongs to an earlier start', async () => {
    const app = deployment()
    for (let n = 0; n < 25; n++) app.store([chat(`a${n}`, turns(1))])
    await start(app)
    const first = structuredClone(app.sent[0])
    await app.deliver(1)
    app.sent.push(first)
    await app.deliver(2)
    expect(app.sent).toHaveLength(1)

    const { files } = await status(app)
    await start(app)
    expect((await status(app)).files).toEqual(files) // Continues, and does not begin again
    expect(app.sent).toHaveLength(2)
    await app.deliver(1) // The message of the earlier start
    expect((await status(app)).files).toEqual(files)
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', files: { imported: 25 } })
  })
})

describe('conversations whose file is gone', () => {
  it('copies them as one message that can be found', async () => {
    const app = deployment()
    oldRecord(app, 'a')
    oldRecord(app, 'g', { source: 'gpt', upload_id: 'gone-too' })
    expect(await reindex(app)).toMatchObject({ phase: 'finished', copied_records: 2 })
    const { body } = await app.call('/api/conversations/a')
    expect(body).toMatchObject({ title: 'Chat a', source: 'claude', create_time: 1000, update_time: 0 })
    expect(body.messages).toMatchObject([{ position: 0, text: 'human: Old words of a' }])
    expect((await app.call('/api/search?q=old+words+of+a')).body.results[0].id).toBe('a')
  })

  it('leaves out notebook chunks and records it cannot read', async () => {
    const app = deployment()
    oldRecord(app, 'chunk', { source: 'doc', notebook_id: 'n' })
    oldRecord(app, 'in-notebook', { notebook_id: 'n' })
    app.kv.set('conv:broken', '{')
    app.kv.set('conv:null', 'null')
    expect(await reindex(app)).toMatchObject({ phase: 'finished', copied_records: 0 })
    expect(app.state().conversations).toEqual([])
  })

  it('goes through every page', async () => {
    const app = deployment()
    for (let n = 0; n < 2000; n++) oldRecord(app, `r${n}`, n % 20 ? { notebook_id: 'n' } : {})
    await start(app)
    // Each message is delivered once, so each run stays within the limit of KV calls.
    expect(await app.deliver(1)).toEqual({ messages: 1, deliveries: 1 })
    expect((await status(app)).phase).toBe('records')
    const { messages, deliveries } = await app.deliver()
    expect(deliveries).toBe(messages)
    expect(await status(app)).toMatchObject({ phase: 'finished', copied_records: 100 })
  })

  it('never replaces an imported conversation, and a file replaces a copy whatever its time', async () => {
    const app = deployment()
    app.store([chat('a', turns(2))])
    oldRecord(app, 'a')
    oldRecord(app, 'b')
    await reindex(app)
    expect(messagesOf(app, 'a')).toBe(4)

    await app.upload([{ ...chat('b', turns(2)), updated_at: undefined, created_at: undefined }])
    expect(messagesOf(app, 'b')).toBe(4)
    expect((await reindex(app)).copied_records).toBe(0)
    expect(messagesOf(app, 'b')).toBe(4)
  })

  it('does not copy a conversation without an ID again when its file was imported', async () => {
    const app = deployment()
    app.store([{ ...chat('', turns(1)), uuid: undefined }])
    app.store([chat('b', turns(1)), { odd: true }])
    oldRecord(app, 'made-up-id', { upload_id: 'u1' })
    oldRecord(app, 'odd', { upload_id: 'u2' }) // The file was imported only in part
    await reindex(app)
    const ids = app.state().conversations.map((c) => c.id.replace(/^content-.*/, 'from content')).sort()
    expect(ids).toEqual(['b', 'from content', 'odd'])
  })
})

describe('cleaning up', () => {
  const cleanup = (app: App, cursor = '') => app.call(`${PATH}/cleanup`, { cursor }, ADMIN_KEY)

  it('deletes only the old vectors of conversations that can be found without them', async () => {
    const app = deployment()
    app.store([chat('a', turns(1)), { ...chat('', turns(1)), uuid: undefined }])
    for (const id of ['a', 'made-up-id']) oldRecord(app, id, { upload_id: 'u1' })
    oldRecord(app, 'gone')
    oldRecord(app, 'chunk', { source: 'doc', notebook_id: 'n' })
    expect((await cleanup(app)).status).toBe(409)
    await start(app)
    expect((await cleanup(app)).status).toBe(409)
    await app.deliver()

    app.all(`UPDATE conversations SET ready = 0 WHERE id = 'gone'`)
    expect((await status(app)).copied_records).toBe(0)
    expect((await cleanup(app)).body).toEqual({ deleted: 2, kept: 1, next_cursor: null })
    expect(app.vectors.map((v) => v.id)).toEqual(['gone', 'chunk'])
    expect([...app.kv.keys()].filter((key) => key.startsWith('conv:'))).toHaveLength(4)
  })

  it('handles one page per call', async () => {
    const app = deployment()
    for (let n = 0; n < 70; n++) oldRecord(app, `r${n}`)
    await reindex(app)
    const first = (await cleanup(app)).body
    expect(first).toMatchObject({ deleted: 50, next_cursor: expect.any(String) })
    expect((await cleanup(app, first.next_cursor)).body).toEqual({ deleted: 20, kept: 0, next_cursor: null })
    expect(app.vectors).toEqual([])
  })

  it('returns 400 for a cursor that is not a string', async () => {
    const app = deployment()
    for (const body of [{ cursor: 5 }, []]) expect((await app.call(`${PATH}/cleanup`, body, ADMIN_KEY)).status).toBe(400)
  })
})

describe('access and progress', () => {
  it('needs an admin key', async () => {
    const app = deployment()
    for (const key of [READ_KEY, INGEST_KEY]) {
      expect((await app.call(PATH, {}, key)).status).toBe(403)
      expect((await app.call(PATH, undefined, key)).status).toBe(403)
      expect((await app.call(`${PATH}/cleanup`, {}, key)).status).toBe(403)
    }
    expect(app.sent).toEqual([])
  })

  it('names a file that is gone to an admin only', async () => {
    const app = deployment()
    const { key } = app.store([chat('a', turns(1))], 'my-secret-project.json')
    const { get } = app.env.UPLOADS_BUCKET
    app.env.UPLOADS_BUCKET.get = (async () => null) as unknown as typeof get
    await start(app)
    await app.deliver(1)
    const shown = await app.call('/api/reindex')
    expect(shown.body.problem).toContain('tries again')
    expect(JSON.stringify(shown.body)).not.toContain('secret')
    expect((await status(app)).last_error).toContain(key)
    app.env.UPLOADS_BUCKET.get = get
    await app.deliver()
    expect(await status(app)).toMatchObject({ phase: 'finished', problem: null, last_error: null })
  })

  it('shows progress to a read key, without file names', async () => {
    const app = deployment()
    expect((await app.call('/api/reindex')).body).toMatchObject({ phase: 'not_started', problem: null })
    app.kv.set('processed:a', '1') // Only versions before v0.5 wrote this
    expect((await app.call('/api/reindex')).body.problem).toContain('earlier version')
    expect((await app.call('/api/reindex', undefined, 'wrong')).status).toBe(401)
    for (let n = 0; n < 25; n++) app.store([chat(`a${n}`, turns(1))])
    await start(app)
    await app.deliver(1)
    expect((await app.call('/api/reindex')).body).toEqual({ phase: 'listing', problem: null, files: { pending: 20, imported: 0, partial: 0, no_conversations: 0, failed: 0 } })
  })
})
