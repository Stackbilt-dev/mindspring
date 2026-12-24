import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import wranglerToml from '../../../wrangler.toml?raw'
import worker from '../../index'
import { chunkMessages } from '../chunk'
import type { IngestionMessage } from '../types'
import { chat, deployment, turns, type Turn } from './deployment'
import { ADMIN_KEY } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

describe('importing again', () => {
  it('writes only which upload has it for an unchanged export, and nothing when that is imported again', async () => {
    const app = deployment()
    const file = [chat('a', turns(3)), chat('b', turns(1)), { ...chat('', turns(1)), uuid: undefined }]
    await app.upload(file)
    const [before, writes, embedded] = [app.state(), app.db.calls.writes, app.embedded.length]
    const { uploadId, status } = await app.upload(file)
    expect(app.db.calls.writes).toBe(writes + 3)
    expect(app.all('SELECT DISTINCT upload_id FROM conversations')).toEqual([{ upload_id: 'u2' }])
    expect(status).toMatchObject({ status: 'completed', indexedConversations: 0, skipped: { conversations: { unchanged: 3 } } })
    for (const id of ['u1', uploadId]) {
      app.kv.set(`upload:${id}`, JSON.stringify({ status: 'processing', fileName: 'conversations.json' }))
      app.sent.push({ uploadId: id, r2Key: `uploads/${id}/conversations.json` })
      await app.deliver()
    }
    expect(app.db.calls.writes).toBe(writes + 3)
    expect(app.embedded).toHaveLength(embedded)
    expect(app.state()).toEqual(before)
  })

  describe('gives an unchanged conversation to the newest upload that has it', () => {
    const owner = (app: ReturnType<typeof deployment>) => app.all('SELECT upload_id, update_time FROM conversations')
    const day = (n: number) => Date.UTC(2026, 0, n) / 1000

    it('so that deleting an older export deletes only what no newer one has', async () => {
      const app = deployment()
      await app.upload([chat('a', turns(3)), chat('b', turns(2)), chat('gone', turns(1))])
      await app.upload([chat('a', turns(3)), chat('b', turns(2), 2), chat('c', turns(1))])
      expect((await app.call('/api/uploads/u1', {}, ADMIN_KEY, 'DELETE')).body.conversations).toBe(1)
      await app.deliver()
      expect(app.all('SELECT id FROM conversations ORDER BY id')).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
      expect(app.find('Answer 2')).toEqual([{ id: 'a', position: 5 }])
    })

    it('also when its update time is earlier there, and keeps the later time', async () => {
      const app = deployment()
      await app.upload([chat('a', turns(1), 5)])
      await app.upload([chat('a', turns(1), 1)])
      expect(owner(app)).toEqual([{ upload_id: 'u2', update_time: day(5) }])
      const { writes } = app.db.calls
      app.kv.set('upload:u2', JSON.stringify({ status: 'processing', fileName: 'conversations.json' }))
      app.sent.push({ uploadId: 'u2', r2Key: 'uploads/u2/conversations.json' })
      await app.deliver()
      expect(app.db.calls.writes).toBe(writes)
      // Uploaded later than the first file, but with an earlier update time.
      await app.upload([chat('a', turns(2), 4)])
      expect(owner(app)).toEqual([{ upload_id: 'u2', update_time: day(5) }])
    })

    it('but not to an older upload that is imported later, which can still have a later time', async () => {
      const app = deployment()
      await app.upload([chat('a', turns(1), 1)], undefined, 5)
      await app.upload([chat('a', turns(1), 1)], undefined, 4)
      expect(owner(app)).toEqual([{ upload_id: 'u1', update_time: day(1) }])
      await app.upload([chat('a', turns(1), 2)], undefined, 3)
      expect(owner(app)).toEqual([{ upload_id: 'u1', update_time: day(2) }])
    })

    it('so that a conversation that changed back stays so when the exports arrive out of order', async () => {
      const app = deployment()
      await app.upload([chat('a', turns(1))], undefined, 1)
      await app.upload([chat('a', turns(1))], undefined, 3)
      const { status } = await app.upload([chat('a', turns(2))], undefined, 2)
      expect(status.skipped.conversations).toEqual({ older_version: 1 })
      expect(app.find('Answer 1')).toEqual([])
    })

    it.each([1, 2])('but never to an upload that is deleted while it stores batch %i', async (at) => {
      const list = Array.from({ length: 200 }, (_, n) => chat(`c${n}`, turns(1)))
      const app = deployment()
      await app.upload(list)
      const { uploadId, key } = app.store(list)
      const { batch } = app.env.DB!
      let batches = 0
      app.env.DB!.batch = (async (statements: D1PreparedStatement[]) => {
        if (++batches === at) {
          app.env.DB!.batch = batch
          await app.call(`/api/uploads/${uploadId}`, {}, ADMIN_KEY, 'DELETE')
        }
        return batch.call(app.env.DB!, statements)
      }) as typeof batch
      app.sent.push({ uploadId, r2Key: key })
      await app.deliver()
      expect(batches).toBe(at)
      // Those it had taken by then are deleted with it, and the others stay.
      expect(app.all('SELECT upload_id, COUNT(*) AS n FROM conversations GROUP BY upload_id')).toEqual([{ upload_id: 'u1', n: 200 - 100 * (at - 1) }])
    })
  })

  it('updates a conversation that grew, embedding only the new part', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(3))])
    app.embedded.length = 0
    const { status } = await app.upload([chat('a', turns(5), 2)])
    expect(status.indexedConversations).toBe(1)
    expect(app.embedded).toEqual([3, 4].map((n) => `title: Chat a | text: user: Question ${n}?\nassistant: Answer ${n}.`))
    expect(app.find('Answer 4')).toEqual([{ id: 'a', position: 9 }])

    const fresh = deployment()
    await fresh.upload([chat('a', turns(5), 2)])
    expect(app.state()).toEqual(fresh.state())
  })

  it('leaves nothing behind when a conversation got shorter, and lets it grow back', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(5)), chat('b', turns(5))])
    await app.upload([chat('a', turns(2), 2)])
    expect(app.find('Answer 4')).toEqual([{ id: 'b', position: 9 }])
    expect(app.conversationVectors.size).toBe(7)
    app.checkIndex()

    const fresh = deployment()
    await fresh.upload([chat('b', turns(5)), chat('a', turns(2), 2)])
    expect(app.state()).toEqual(fresh.state())

    await app.upload([chat('a', turns(5), 3)])
    expect(app.conversationVectors.size).toBe(10)
    expect(app.state().stale).toEqual([])
  })

  it('keeps vectors that are in use again before the old ones were deleted', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(5))])
    const remove = app.index.deleteByIds
    app.index.deleteByIds = async () => { throw new Error('Vectorize is down') }
    expect((await app.upload([chat('a', turns(2), 2)])).status.status).toBe('failed')
    app.index.deleteByIds = remove
    await app.upload([chat('a', turns(5), 3)])
    expect(app.conversationVectors.size).toBe(5)
  })

  it('moves chunks to their new messages and updates times', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(2))])
    const next = chat('a', turns(2), 2)
    // One more reply in the first exchange shifts the second one.
    next.chat_messages.splice(2, 0, { uuid: 'extra', sender: 'assistant', text: 'More.' })
    await app.upload([{ ...next, created_at: '2025-12-31T00:00:00Z' }])
    expect(app.state().chunks.map((c) => [c.first_position, c.last_position, c.preview])).toEqual([
      [0, 2, 'user: Question 0?\nassistant: Answer 0.\nassistant: More.'],
      [3, 4, 'user: Question 1?\nassistant: Answer 1.'],
    ])
    expect(app.all('SELECT create_time FROM conversations')).toEqual([{ create_time: Date.UTC(2025, 11, 31) / 1000 }])
  })

  it('embeds every chunk again when the title changes', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(2))])
    app.embedded.length = 0
    await app.upload([chat('a', turns(2), 2, 'Renamed')])
    expect(app.embedded).toHaveLength(2)
    expect(app.state().conversations[0].title).toBe('Renamed')
  })

  it('does not replace a newer conversation with an older one', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(4), 5)])
    const before = app.state()
    const { status } = await app.upload([chat('a', turns(2), 2)])
    expect(app.state()).toEqual(before)
    expect(status.skipped.conversations).toEqual({ older_version: 1 })
  })

  it('keeps the newest of several versions in one file', async () => {
    const app = deployment()
    const { status } = await app.upload([chat('a', turns(1), 1), chat('a', turns(3), 3), chat('a', turns(2), 2)])
    expect(app.find('Answer 2')).toEqual([{ id: 'a', position: 5 }])
    expect(status).toMatchObject({ indexedConversations: 1, skipped: { conversations: { duplicate: 2 } } })
  })
})

describe('a crash while importing', () => {
  const before = [chat('a', turns(5)), chat('b', turns(2)), chat('c', turns(2))]
  const after = [chat('a', turns(2), 2), chat('b', turns(4), 2), chat('c', turns(2)), chat('d', turns(3))]

  const crashes: Record<string, (app: ReturnType<typeof deployment>) => void> = {
    'while storing the rows': (app) => void (app.db.calls.failBatch = 1),
    'while marking them ready': (app) => void (app.db.calls.failBatch = 2),
    'before the vectors are stored': (app) => void app.failUpserts.push(2),
    'after the vectors are stored': (app) => {
      const upsert = app.index.upsert
      app.index.upsert = async (vectors) => {
        await upsert(vectors)
        app.index.upsert = upsert
        throw new Error('connection lost')
      }
    },
    'before stale vectors are deleted': (app) => {
      const remove = app.index.deleteByIds
      app.index.deleteByIds = async () => {
        app.index.deleteByIds = remove
        throw new Error('connection lost')
      }
    },
  }

  it.each(Object.entries(crashes))('%s loses and duplicates nothing', async (_name, crash) => {
    const clean = deployment()
    await clean.upload(before)
    await clean.upload(after)

    const app = deployment()
    await app.upload(before)
    crash(app)
    const { deliveries, status } = await app.upload(after)
    expect(deliveries).toBe(2)
    expect(app.state()).toEqual(clean.state())
    expect(app.state().conversations.every((c) => c.ready === 1)).toBe(true)
    expect(status).toMatchObject({ status: 'completed', indexedConversations: 3, skipped: { conversations: { unchanged: 1 } } })
    app.checkIndex()
  })

  it('is repaired by the next upload when every retry failed', async () => {
    const app = deployment()
    app.failUpserts.push(1, 2, 3, 4)
    const failed = await app.upload(before)
    expect(failed).toMatchObject({ deliveries: 4, status: { status: 'failed' } })
    await app.upload(before)
    const clean = deployment()
    await clean.upload(before)
    expect(app.state()).toEqual(clean.state())
  })
})

describe('which version wins', () => {
  const old = turns(1)
  const grown = turns(3)

  it('keeps the newer one when an undone change is imported late', async () => {
    const app = deployment()
    await app.upload([chat('a', old, 1)])
    await app.upload([chat('a', old, 3)])
    const { status } = await app.upload([chat('a', grown, 2)])
    expect(status.skipped.conversations).toEqual({ older_version: 1 })
    expect(app.state().chunks).toHaveLength(1)
  })

  it('takes both times from the same file, so that a mixed pair cannot beat a newer version', async () => {
    const app = deployment()
    await app.upload([chat('a', old, 1)], undefined, 3)
    await app.upload([chat('a', old, 2)], undefined, 1)
    const { status } = await app.upload([chat('a', grown, 2)], undefined, 2)
    expect(status.indexedConversations).toBe(1)
    expect(app.state().chunks).toHaveLength(3)
  })

  it('uses the upload time when update times are equal or missing', async () => {
    const createdOnly = (t: Turn[]) => ({ ...chat('a', t), updated_at: undefined })
    const undated = (t: Turn[]) => ({ ...chat('a', t), updated_at: undefined, created_at: undefined })
    for (const version of [createdOnly, undated]) {
      const app = deployment()
      await app.upload([version(grown)], undefined, 5)
      expect((await app.upload([version(old)], undefined, 1)).status.skipped.conversations).toEqual({ older_version: 1 })
      expect((await app.upload([version(turns(2))], undefined, 9)).status.indexedConversations).toBe(1)
      expect((await app.upload([version(old)], undefined, 7)).status.skipped.conversations).toEqual({ older_version: 1 })
    }
  })

  it('uses the newest message time when the export has no update time', async () => {
    const at = (day: number, t: Turn[]) => {
      const c = chat('a', t)
      return { ...c, updated_at: undefined, chat_messages: c.chat_messages.map((m) => ({ ...m, created_at: `2026-02-0${day}T00:00:00Z` })) }
    }
    const app = deployment()
    await app.upload([at(5, grown)])
    expect((await app.upload([at(2, old)])).status.skipped.conversations).toEqual({ older_version: 1 })
  })

  it('imports one upload at a time, which the comparison relies on', () => {
    expect(wranglerToml).toMatch(/^max_concurrency = 1\b/m)
  })
})

/** Run with setTimeout firing at once, for pauses the import makes. */
async function withoutPauses<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    let done = false
    const result = run().finally(() => void (done = true))
    while (!done) {
      await vi.advanceTimersByTimeAsync(1100)
      await new Response('x').text() // Lets streams make progress
    }
    return await result
  } finally {
    vi.useRealTimers()
  }
}

describe('limits of the platform', () => {
  it.each([1000, 2000])('finishes an NDJSON file whose last line ends a run (%i lines)', async (count) => {
    const lines = Array.from({ length: count }, (_, n) => JSON.stringify(chat(`c${n}`, turns(1))))
    for (const end of ['', '\n']) {
      const app = deployment()
      const { status, messages } = await app.upload(lines.join('\n') + end, 'export.ndjson')
      expect(status).toMatchObject({ status: 'completed', indexedConversations: count })
      expect(messages).toBe(count / 1000)
    }
  })

  it('reports a JSON file cut off exactly where a run ends', async () => {
    const items = Array.from({ length: 1000 }, (_, n) => JSON.stringify(chat(`c${n}`, turns(1))))
    const { status } = await deployment().upload(`[${items.join(',')}`)
    expect(status).toMatchObject({ status: 'completed', skipped: { conversations: { unreadable_json: 1 } } })
  })

  it('writes the status rarely enough for KV', async () => {
    const app = deployment()
    const items = Array.from({ length: 900 }, (_, n) => chat(`c${n}`, turns(1)))
    await app.upload(items)
    const { status, deliveries } = await app.upload(items)
    expect(deliveries).toBe(1)
    expect(status).toMatchObject({ status: 'completed', skipped: { conversations: { unchanged: 900 } } })
  })

  it('waits and tries again when KV refuses the final status, and retries if it keeps refusing', async () => {
    const app = deployment()
    const put = app.env.KV.put.bind(app.env.KV)
    let refusals = 2
    app.env.KV.put = (async (key: string, value: string) => {
      if (key.startsWith('upload:') && refusals-- > 0) throw new Error('KV PUT failed: 429 Too Many Requests')
      return put(key, value)
    }) as typeof put
    const run = () => withoutPauses(() => app.upload([chat('a', turns(1))]))
    expect(await run()).toMatchObject({ deliveries: 1, status: { status: 'completed' } })
    refusals = 6 // The status of the first delivery, and the one that says why it failed
    expect(await run()).toMatchObject({ deliveries: 2, status: { status: 'completed' } })
  })

  it('completes an import although logging and progress cannot be stored', async () => {
    const app = deployment()
    const put = app.env.KV.put.bind(app.env.KV)
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 6000)) // Every batch is due to store progress
    app.env.KV.put = (async (key: string, value: string) => {
      const final = key.startsWith('upload:') && JSON.parse(value).status === 'completed'
      if (!final) throw new Error('KV is down')
      return put(key, value)
    }) as typeof put
    const items = Array.from({ length: 150 }, (_, n) => chat(`c${n}`, turns(1)))
    const result = await withoutPauses(() => app.upload(items))
    expect(result).toMatchObject({ deliveries: 1, status: { status: 'completed', indexedConversations: 150 } })
  })

  it('still retries when the reason for a failure cannot be logged', async () => {
    const app = deployment()
    const put = app.env.KV.put.bind(app.env.KV)
    app.env.KV.put = (async (key: string, value: string) => {
      if (!key.startsWith('upload:')) throw new Error('KV is down')
      return put(key, value)
    }) as typeof put
    app.failUpserts.push(1)
    expect(await app.upload([chat('a', turns(1))])).toMatchObject({ deliveries: 2, status: { status: 'completed' } })
  })

  it('starts a new batch after 8 MB', async () => {
    const padded = (id: string) => JSON.stringify(chat(id, turns(1))).replace('{', `{${' '.repeat(5_000_000)}`)
    const small = deployment()
    await small.upload([chat('a', turns(1)), chat('b', turns(1)), chat('c', turns(1))])
    const large = deployment()
    await large.upload(`[${['a', 'b', 'c'].map(padded).join(',')}]`)
    // Both check once whether the upload was deleted.
    expect(large.db.calls.queries - 1).toBe(2 * (small.db.calls.queries - 1))
  })

  it('fails when Workers AI returns too few vectors', async () => {
    const app = deployment()
    const vector = { embedding: new Array(512).fill(0.1) }
    app.env.AI.run = (async () => ({ data: [vector] })) as unknown as Ai['run']
    const { status } = await app.upload([chat('a', turns(2))])
    expect(status).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('embedding model') })
    expect(String(vi.mocked(console.error).mock.calls)).toContain('returned 1 vectors for 2 texts')
  })

  it('ignores a second delivery of a completed upload', async () => {
    const app = deployment()
    await app.upload([chat('a', turns(1))])
    const queries = app.db.calls.queries
    const message = { body: { uploadId: 'u1', r2Key: 'u1' }, attempts: 1, ack: () => undefined, retry: () => undefined }
    await worker.queue({ messages: [message] } as unknown as MessageBatch<IngestionMessage>, app.env)
    expect(app.db.calls.queries).toBe(queries)
  })

  it('stores text without NUL characters or halves of characters', async () => {
    const app = deployment()
    const tomatoes = `a${'🍅'.repeat(200_000)}`
    await app.upload([chat('a', [['before\0after', 'Yes.'], [tomatoes, 'Yes.']])])
    const texts = (position: number) => app.all('SELECT text FROM messages WHERE position = ? ORDER BY part', position).map((r) => r.text as string)
    expect(texts(0)).toEqual(['beforeafter'])
    expect(texts(2).length).toBeGreaterThan(1)
    expect(texts(2).join('') === tomatoes).toBe(true)
    expect(app.all('SELECT preview FROM conversation_chunks').some((r) => /[\uFFFD\uD800-\uDFFF]/u.test(r.preview as string))).toBe(false)
  })
})

describe('large imports', () => {
  it.each(['conversations.json', 'export.ndjson'])('continues %s in new queue messages', async (name) => {
    const app = deployment()
    const items = Array.from({ length: 2150 }, (_, n) => (n % 500 === 7 ? {} : chat(`ü${n}`, turns(1))))
    const lines = items.map((item) => JSON.stringify(item))
    app.failUpserts.push(13) // In the second message
    const { messages, deliveries, status } = await app.upload(name.endsWith('ndjson') ? lines.join('\n') : `[${lines.join(',')}]`, name)
    expect(messages).toBe(3)
    expect(deliveries).toBe(4)
    expect(app.state().conversations).toHaveLength(2145)
    expect(status).toMatchObject({
      status: 'completed', totalConversations: 2150, indexedConversations: 2145,
      skipped: { conversations: { unrecognized_format: 5 } },
    })
  })

  it('continues a file whose root is an object', async () => {
    const items = Object.fromEntries(Array.from({ length: 1500 }, (_, n) => [`key:${n}`, n === 999 ? 7 : chat(`c${n}`, turns(1))])) // A run ends at the 7
    const { messages, status } = await deployment().upload(items)
    expect(messages).toBe(2)
    expect(status).toMatchObject({ status: 'completed', totalConversations: 1500, indexedConversations: 1499, skipped: { conversations: { unrecognized_format: 1 } } })
  })

  it('stores a message larger than a D1 row, and finds a phrase near its end', async () => {
    const app = deployment()
    const long = `${'🍅庭"\\\n'.repeat(500_000)} the needle in the haystack`
    const { status } = await app.upload([chat('a', [['Long?', long], ['And?', 'Done.']])])
    expect(status.status).toBe('completed')
    const parts = app.all('SELECT text FROM messages WHERE position = 1 ORDER BY part')
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.map((p) => p.text).join('') === long).toBe(true)
    expect(app.find('needle in the haystack')).toEqual([{ id: 'a', position: 1 }])
  })

  it('uses few D1 queries, however many messages a batch has', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 100 }, (_, n) => chat(`c${n}`, turns(20))))
    expect(app.db.calls.queries).toBeLessThan(10)
  })
})

describe('chunks', () => {
  const messages = (...texts: Array<[string, string]>) =>
    texts.map(([role, text], position) => ({ id: `m${position}`, role, text, create_time: null, position }))

  it('makes one chunk per exchange', () => {
    const chunks = chunkMessages(messages(['system', 'S'], ['user', 'A'], ['user', 'B'], ['assistant', 'C'], ['tool', 'D'], ['assistant', 'E'], ['user', 'F']))
    expect(chunks).toEqual([
      { first_position: 0, last_position: 0, text: 'system: S' },
      { first_position: 1, last_position: 5, text: 'user: A\nuser: B\nassistant: C\ntool: D\nassistant: E' },
      { first_position: 6, last_position: 6, text: 'user: F' },
    ])
  })

  it('covers all of a long exchange, with overlap and the right positions', () => {
    const words = Array.from({ length: 1000 }, (_, n) => `word${n}`)
    const chunks = chunkMessages(messages(['user', words.slice(0, 500).join(' ')], ['assistant', words.slice(500).join(' ')]))
    expect(chunks.length).toBeGreaterThan(4)
    expect(chunks.every((c) => c.text.length <= 1500)).toBe(true)
    for (const [n, word] of words.entries()) {
      const holders = chunks.filter((c) => new RegExp(`\\b${word}\\b`).test(c.text))
      expect(holders.length).toBeGreaterThan(0)
      const position = n < 500 ? 0 : 1
      expect(holders.every((c) => c.first_position <= position && position <= c.last_position)).toBe(true)
    }
    expect(chunks[1].text.slice(0, 20)).toBe(chunks[0].text.slice(-200).slice(0, 20))
  })

  it('never cuts a character in half', () => {
    const chunks = chunkMessages(messages(['user', '🍅'.repeat(3000)]))
    expect(chunks.every((c) => c.text.isWellFormed())).toBe(true)
  })
})
