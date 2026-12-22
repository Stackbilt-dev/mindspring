import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chat, deployment, turns } from './deployment'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

const filler = (words: number, seed = 'word') => Array.from({ length: words }, (_, n) => `${seed}${n}`).join(' ')
const search = (app: ReturnType<typeof deployment>, query: string, more = '') =>
  app.call(`/api/search?q=${encodeURIComponent(query)}${more}`)
const ids = (body: { results: Array<{ id: string }> }) => body.results.map((r) => r.id)

describe('conversation search', () => {
  it('finds a phrase near the end of a long conversation and links to its message', async () => {
    const app = deployment()
    const long = turns(400)
    long[390] = ['Where is the spare key?', `${filler(300)} The spare key is under the blue flowerpot.`]
    await app.upload([chat('long', long), chat('other', turns(5))])
    const { body } = await search(app, 'key is under the blue flowerpot')
    expect(body.results[0]).toMatchObject({
      id: 'long',
      position: 781,
      url: 'https://example.test/#/conversation/long/781',
      text: expect.stringContaining('blue flowerpot'),
    })
    expect(body.results[0]).not.toHaveProperty('key')
  })

  it('ranks an exact error message first', async () => {
    const app = deployment()
    const error = "TypeError: Cannot read properties of undefined (reading 'map')"
    const similar = Array.from({ length: 30 }, (_, n) =>
      chat(`near${n}`, [['TypeError: cannot read map', 'undefined properties of map: cannot read. Reading TypeError properties']])
    )
    await app.upload([...similar, chat('exact', [['Help', `${filler(150)} ${error} ${filler(80, 'more')}`]])])
    const { body } = await search(app, error)
    expect(body.results[0]).toMatchObject({ id: 'exact', position: 1 })
    expect(body.results[0].text).toContain('Cannot read properties of undefined')
  })

  it('does not let a phrase that many conversations contain hide a better match', async () => {
    const app = deployment()
    const common = Array.from({ length: 60 }, (_, n) => chat(`c${n}`, [['Hi', `how do i ${filler(60, `x${n}y`)}`]]))
    await app.upload([...common, chat('best', [['i do how', 'i do how']])])
    expect(ids((await search(app, 'how do i', '&limit=50')).body)).toContain('best')
  })

  it('finds by meaning, and by a word the vectors miss', async () => {
    const app = deployment()
    await app.upload([
      chat('car', [['My car', 'The car is red']]),
      chat('rare', [['Notes', `${filler(200)} zyzzyva ${filler(200, 'more')}`]]),
    ])
    const meaning = (await search(app, 'automobile')).body
    expect(ids(meaning)).toEqual(['car'])
    expect(meaning.results[0].score).toBeGreaterThan(0.3)
    const keyword = (await search(app, 'zyzzyva')).body
    expect(keyword.results).toMatchObject([{ id: 'rare', score: null, position: 1, text: expect.stringContaining('zyzzyva') }])
    expect((await search(app, 'giraffe')).body).toMatchObject({ count: 0, results: [], incomplete: false })
  })

  it('does not return conversations that share only common words with the question', async () => {
    const app = deployment()
    const chats = Array.from({ length: 20 }, (_, n) => chat(`c${n}`, [['Notes', `what do you ${filler(80, `x${n}y`)}`]]))
    await app.upload([...chats, chat('zoo', [['Notes', `giraffes ${filler(200)}`]])])
    expect(ids((await search(app, 'what do giraffes eat')).body)).toEqual(['zoo'])
    expect((await search(app, 'what do penguins eat')).body.count).toBe(0)
    expect((await search(app, 'what do')).body.count).toBe(10)
  })

  it('returns each conversation once, and says when one long conversation crowded out others', async () => {
    const app = deployment()
    const cars = Array.from({ length: 150 }, (): [string, string] => ['car', 'car'])
    await app.upload([chat('crowd', cars), chat('small', [['car wash', 'vehicle cleaning day']])])
    const { body } = await search(app, 'automobile')
    expect(ids(body)).toEqual(['crowd'])
    expect(body.incomplete).toBe(true)
    expect(ids((await search(app, 'car')).body)).toEqual(['crowd', 'small'])
    expect((await search(app, 'automobile', '&limit=1')).body.incomplete).toBe(false)
  })

  it.each(['"', '" OR "', 'AND', 'a NOT b', 'one "two three', 'NEAR(a b)', 'text:x', 'a*', '-a', '(', "it's a \"quoted\" phrase", '日本語', '🙂', '...', '\0a b c'])(
    'treats %j as text, not as query syntax',
    async (query) => {
      const app = deployment()
      await app.upload([chat('c1', [['x', 'y']])])
      expect((await search(app, query)).status).toBe(200)
    }
  )

  it('accepts limit=100 and returns at most 50', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 60 }, (_, n) => chat(`c${n}`, [['car', `car ${n}`]])))
    expect((await search(app, 'car', '&limit=100')).body.count).toBe(50)
  })

  it('drops a match whose chunk is gone, while Vectorize still returns it', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['boat', 'boat'], ['car', 'car']])])
    app.index.deleteByIds = async () => undefined
    await app.upload([chat('c1', [['boat', 'boat']], 2)])
    expect((await search(app, 'car')).body.count).toBe(0)
    expect((await search(app, 'boat')).body.count).toBe(1)
  })

  it('leaves notebook chunks out', async () => {
    const metadata = { id: 'k1', title: 'Chunk', text_preview: 'car', source: 'doc', notebook_id: 'n' }
    const app = deployment({ vectors: [{ id: 'k1', score: 1, metadata }] })
    await app.upload([chat('c1', [['car', 'car']])])
    expect(ids((await search(app, 'car')).body)).toEqual(['c1'])
  })
})

describe('chat over conversations', () => {
  const ask = async (app: ReturnType<typeof deployment>, question: string) => {
    const res = await app.call('/api/chat', { question })
    const { messages } = (app.textCalls.at(-1)?.input ?? {}) as { messages?: Array<{ content: string }> }
    return { ...res, prompt: messages?.[0].content ?? '' }
  }

  it('gives the model the whole passage, found by meaning', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['car car car car car car', `${'car '.repeat(200)} The answer is 42.`]])])
    const { body, prompt } = await ask(app, 'automobile')
    expect(body.sources).toMatchObject([{ id: 'c1', position: 0, url: 'https://example.test/#/conversation/c1/0' }])
    expect(prompt).toContain('The answer is 42.')
  })

  it('gives the model the part of a long message that a keyword matched', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['Notes', `${filler(1000)} zyzzyva means 42. ${filler(1000, 'more')}`]])])
    const { body, prompt } = await ask(app, 'zyzzyva')
    expect(body.sources).toMatchObject([{ id: 'c1', position: 1, score: null }])
    expect(prompt).toContain('zyzzyva means 42.')
    expect(prompt).not.toMatch(/NaN|null|relevance: 0%/)
  })

  it('answers without the model when nothing matches', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['car', 'car']])])
    const { status, body } = await ask(app, 'giraffe')
    expect(status).toBe(200)
    expect(body).toMatchObject({ sources: [], incomplete: false, answer: expect.stringContaining("couldn't find") })
    expect(app.textCalls).toHaveLength(0)
  })
})

describe('GET /api/conversations', () => {
  it('lists every conversation once, newest first, also when times are equal', async () => {
    const app = deployment()
    const at = (n: number) => ({ ...chat(`c${n}`, [['Hello', 'Hi']]), created_at: new Date(Date.UTC(2026, 0, 1 + Math.floor(n / 3))).toISOString() })
    await app.upload(Array.from({ length: 10 }, (_, n) => at(n)))
    const seen: Array<{ id: string; create_time: number }> = []
    let cursor: string | null = ''
    for (let page = 0; cursor !== null && page < 9; page++) {
      const { body }: { body: any } = await app.call(`/api/conversations?limit=4&cursor=${encodeURIComponent(cursor)}`)
      seen.push(...body.conversations)
      cursor = body.next_cursor
    }
    expect(new Set(seen.map((c) => c.id)).size).toBe(10)
    expect(seen).toHaveLength(10)
    expect(seen.map((c) => c.create_time)).toEqual(seen.map((c) => c.create_time).sort((a, b) => b - a))
    expect(seen[0]).toMatchObject({ id: 'c9', title: 'Chat c9', text: 'Hello', source: 'claude' })
    expect(seen[0]).not.toHaveProperty('key')
  })

  it.each(['x', '1_2', `_${'a'.repeat(32)}`, `1e999_${'a'.repeat(32)}`, `1.2.3_${'a'.repeat(32)}`])('answers cursor %j with 400', async (cursor) => {
    expect((await deployment().call(`/api/conversations?cursor=${cursor}`)).status).toBe(400)
  })

  it('returns messages with their positions, and a very long message in one piece', async () => {
    const app = deployment()
    const long = 'x'.repeat(600_000)
    await app.upload([chat('a/b ü', [['Question', long]])])
    const { status, body } = await app.call(`/api/conversations/${encodeURIComponent('a/b ü')}`)
    expect(status).toBe(200)
    expect(body.messages).toMatchObject([
      { position: 0, role: 'user', text: 'Question' },
      { position: 1, role: 'assistant' },
    ])
    expect(body.messages[1].text === long).toBe(true)
    expect(body.text.startsWith('Title: Chat a/b ü\n\nuser: Question\nassistant: xxx')).toBe(true)
    expect((await app.call('/api/conversations/unknown')).status).toBe(404)
  })

  it.each(['abc', '-5', '0', ''])('answers limit=%j with 400 instead of an empty result', async (limit) => {
    const app = deployment()
    await app.upload([chat('c0', [['car', 'car']])])
    for (const path of ['/api/search?q=x&', '/api/conversations?', '/api/conversations/c0/similar?']) {
      expect((await app.call(`${path}limit=${limit}`)).status).toBe(400)
    }
  })
})

describe('GET /api/conversations/:id/similar', () => {
  it('finds conversations on the same topics without calling Workers AI', async () => {
    const app = deployment()
    await app.upload([
      chat('c1', [['car', 'engine'], ['boat', 'sail']]),
      chat('both', [['car', 'engine'], ['boat', 'sail']]),
      chat('one', [['car', 'engine']]),
      chat('none', [['bread', 'flour']]),
    ])
    app.settings.aiError = 'must not be called'
    const { status, body } = await app.call('/api/conversations/c1/similar?limit=2')
    expect(status).toBe(200)
    expect(ids(body)).toEqual(['both', 'one'])
    expect(body.results[0]).toMatchObject({ position: expect.any(Number), url: expect.stringContaining('#/conversation/both/') })
  })

  it('tells an unknown conversation from a failed search', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['car', 'car']])])
    expect((await app.call('/api/conversations/nope/similar')).status).toBe(404)
    app.settings.vectorizeDown = true
    expect(await app.call('/api/conversations/c1/similar')).toMatchObject({ status: 502, body: { code: 'search_failed' } })
  })
})

describe('stats and health', () => {
  it('counts conversations and messages', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['Question', 'x'.repeat(600_000)]]), chat('c2', turns(2))])
    const { body } = await app.call('/api/stats')
    expect(body).toMatchObject({ conversations: 2, messages: 6, description: { vectorCount: app.conversationVectors.size } })
  })

  it('names the part that fails, and logs why', async () => {
    const app = deployment()
    app.env.VECTORIZE.describe = async () => ({}) as never
    expect(await app.call('/api/health')).toMatchObject({ status: 200, body: { status: 'healthy' } })
    app.settings.vectorizeDown = true
    expect(await app.call('/api/health')).toMatchObject({
      status: 503,
      body: { status: 'degraded', checks: { database: 'ok', conversations: 'error', notebooks: 'ok', ai: 'ok' } },
    })
    expect(vi.mocked(console.error).mock.calls.flat().map(String).join()).toContain('internal detail')
  })
})
