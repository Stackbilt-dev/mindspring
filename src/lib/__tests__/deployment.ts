import { d1 } from '../../../tests/d1.mjs'
import worker from '../../index'
import type { IngestionMessage } from '../types'
import { READ_KEY, fakeContext, fakeEnv, type FakeEnvOptions } from './fake-env'

export type Turn = [question: string, answer: string]
export const chat = (uuid: string, turns: Turn[], day = 1, name = `Chat ${uuid}`) => ({
  uuid,
  name,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
  chat_messages: turns.flatMap(([question, answer], n) => [
    { uuid: `${uuid}-q${n}`, sender: 'human', text: question },
    { uuid: `${uuid}-a${n}`, sender: 'assistant', text: answer },
  ]),
})
export const turns = (count: number): Turn[] => Array.from({ length: count }, (_, n) => [`Question ${n}?`, `Answer ${n}.`])

/** One deployment. Each upload is delivered up to 4 times, as wrangler.toml allows. */
export function deployment(options: FakeEnvOptions = {}) {
  const db = d1()
  const files: Record<string, string> = {}
  const failUpserts: number[] = []
  const uploadedAt: Record<string, Date> = {}
  const settings: FakeEnvOptions = { ...options, db, files, uploadedAt, failUpserts }
  const fake = fakeEnv(settings)
  const index = fake.env.CONVERSATION_INDEX as unknown as { upsert(v: unknown): Promise<void>; deleteByIds(ids: string[]): Promise<void> }
  let uploads = 0
  let die = () => {}
  /** Messages that were delivered 4 times without success. */
  const deadLetters: IngestionMessage[] = []
  /** Out of memory: this run ends here, so not even its error handling runs. Return the result from a mock. */
  const kill = () => {
    die()
    return new Promise<never>(() => {})
  }

  /** `order` is when the file was uploaded, if that differs from when it is imported. */
  const upload = async (conversations: unknown, name = 'conversations.json', order?: number) => {
    const { uploadId } = store(conversations, name, order)
    fake.sent.push({ uploadId, r2Key: `uploads/${uploadId}/${name}` })
    const counts = await deliver()
    return { ...counts, uploadId, status: JSON.parse(fake.kv.get(`upload:${uploadId}`)!) }
  }
  /** Put a file in the bucket without importing it. */
  const store = (conversations: unknown, name = 'conversations.json', order?: number) => {
    const uploadId = `u${++uploads}`
    const key = `uploads/${uploadId}/${name}`
    files[key] = typeof conversations === 'string' ? conversations : JSON.stringify(conversations)
    uploadedAt[key] = new Date(Date.UTC(2026, 5, order ?? uploads))
    fake.kv.set(`upload:${uploadId}`, JSON.stringify({ status: 'processing', r2Key: key, fileName: name, createdAt: uploadedAt[key] }))
    return { uploadId, key }
  }
  /** Deliver every queued message until none is left, or `max` of them. */
  const deliver = async (max = Infinity, beforeRun = () => {}) => {
    let deliveries = 0
    let messages = 0
    for (let next: IngestionMessage | undefined; messages < max && (next = fake.sent.shift()); ) {
      messages++
      let retry = true
      for (let attempt = 0; retry && attempt < 4; attempt++) {
        retry = false
        deliveries++
        fake.nextDelivery()
        beforeRun()
        const message = { body: structuredClone(next), attempts: attempt + 1, ack: () => undefined, retry: () => void (retry = true) }
        const killed = new Promise<void>((resolve) => {
          die = () => {
            retry = true
            resolve()
          }
        })
        await Promise.race([worker.queue({ messages: [message] } as unknown as MessageBatch<IngestionMessage>, fake.env), killed])
      }
      if (retry) deadLetters.push(next)
    }
    return { deliveries, messages }
  }
  const all = (sql: string, ...params: unknown[]) => db.sqlite.prepare(sql).all(...params)
  /** Everything stored, without the values that name the upload. */
  const state = () => ({
    conversations: all('SELECT key, id, title, update_time, content_hash, ready FROM conversations ORDER BY key'),
    messages: all('SELECT conversation_key, position, part, id, role, text FROM messages ORDER BY 1, 2, 3'),
    chunks: all('SELECT * FROM conversation_chunks ORDER BY 1, 2'),
    stale: all('SELECT * FROM stale_vectors'),
    vectors: [...fake.conversationVectors.keys()].sort(),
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
  /** `settings` can change between calls, for example to make Vectorize fail. Calls the API, with POST if there is a body. */
  const call = async (path: string, body?: unknown, key = READ_KEY, method = body ? 'POST' : 'GET') => {
    const res = await worker.fetch(
      new Request(`https://example.test${path}`, {
        method,
        headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      fake.env,
      fakeContext
    )
    const text = await res.text()
    return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text }
  }
  return { ...fake, settings, call, db, index, failUpserts, files, upload, store, deliver, kill, deadLetters, all, state, find, checkIndex }
}
