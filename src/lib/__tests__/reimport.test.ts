import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { d1 } from '../../../tests/d1.mjs'
import worker from '../../index'
import { chunkMessages } from '../chunk'
import type { IngestionMessage } from '../types'
import { fakeEnv } from './fake-env'

type Turn = [question: string, answer: string]
const chat = (uuid: string, turns: Turn[], day = 1, name = `Chat ${uuid}`) => ({
  uuid,
  name,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
  chat_messages: turns.flatMap(([question, answer], n) => [
    { uuid: `${uuid}-q${n}`, sender: 'human', text: question },
    { uuid: `${uuid}-a${n}`, sender: 'assistant', text: answer },
  ]),
})
const turns = (count: number): Turn[] => Array.from({ length: count }, (_, n) => [`Question ${n}?`, `Answer ${n}.`])

/** One deployment. Each upload is delivered up to 4 times, as wrangler.toml allows. */
function deployment() {
  const db = d1()
  const files: Record<string, string> = {}
  const failUpserts: number[] = []
  const fake = fakeEnv({ db, files, failUpserts })
  const index = fake.env.CONVERSATION_INDEX as unknown as { upsert(v: unknown): Promise<void>; deleteByIds(ids: string[]): Promise<void> }
  let uploads = 0

  const upload = async (conversations: unknown, name = 'conversations.json') => {
    const uploadId = `u${++uploads}`
    files[uploadId] = typeof conversations === 'string' ? conversations : JSON.stringify(conversations)
    fake.kv.set(`upload:${uploadId}`, JSON.stringify({ status: 'processing', fileName: name }))
    fake.sent.push({ uploadId, r2Key: uploadId })
    let deliveries = 0
    let messages = 0
    for (let next = fake.sent.shift(); next; next = fake.sent.shift()) {
      messages++
      for (let retry = true, attempt = 0; retry && attempt < 4; attempt++) {
        retry = false
        deliveries++
        const message = { body: structuredClone(next), ack: () => undefined, retry: () => void (retry = true) }
        await worker.queue({ messages: [message] } as unknown as MessageBatch<IngestionMessage>, fake.env)
      }
    }
    return { deliveries, messages, status: JSON.parse(fake.kv.get(`upload:${uploadId}`)!) }
  }
  const all = (sql: string, ...params: unknown[]) => db.sqlite.prepare(sql).all(...params)
  /** Everything stored, without the values that name the upload. */
  const state = () => ({
    conversations: all('SELECT key, id, title, update_time, content_hash, ready FROM conversations ORDER BY key'),
    messages: all('SELECT conversation_key, position, part, id, role, text FROM messages ORDER BY 1, 2, 3'),
    chunks: all('SELECT * FROM conversation_chunks ORDER BY 1, 2'),
    stale: all('SELECT * FROM stale_vectors'),
    vectors: [...fake.conversationVectors].sort(),
  })
  /** Messages with this exact phrase, best first. */
  const find = (phrase: string) =>
    all(
      `SELECT c.id, m.position FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
       JOIN conversations c ON c.key = m.conversation_key WHERE messages_fts MATCH ? ORDER BY rank`,
      `"${phrase.replaceAll('"', '""')}"`
    )
  /** Fails if the keyword index and the messages differ. */
  const checkIndex = () => all(`INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)`)
  return { ...fake, db, index, failUpserts, upload, all, state, find, checkIndex }
}

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

describe('importing again', () => {
  it('writes nothing for an unchanged export', async () => {
    const app = deployment()
    const file = [chat('a', turns(3)), chat('b', turns(1)), { ...chat('', turns(1)), uuid: undefined }]
    await app.upload(file)
    const [before, writes, embedded] = [app.state(), app.db.calls.writes, app.embedded.length]
    const { status } = await app.upload(file)
    expect(app.db.calls.writes).toBe(writes)
    expect(app.embedded).toHaveLength(embedded)
    expect(app.state()).toEqual(before)
    expect(status).toMatchObject({ status: 'completed', indexedConversations: 0, skipped: { conversations: { unchanged: 3 } } })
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
