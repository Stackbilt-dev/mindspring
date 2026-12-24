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

  it('does not treat two words as a phrase', async () => {
    const app = deployment()
    const weak = chat('weak', [['x', `${filler(300)} garden shed ${filler(300, 'more')}`]])
    await app.upload([weak, chat('best', [['shed, garden', 'shed: garden']])])
    expect(ids((await search(app, 'garden shed')).body)[0]).toBe('best')
  })

  it('puts an exact phrase first when 10 conversations have it, but not when 11 do', async () => {
    const order = async (count: number) => {
      const app = deployment()
      const phrase = Array.from({ length: count }, (_, n) => chat(`p${n}`, [['x', `${filler(200, `x${n}y`)} how do i ${filler(200, `z${n}y`)}`]]))
      await app.upload([...phrase, ...Array.from({ length: 15 }, (_, n) => chat(`best${n}`, [['i do how', 'i do how']]))])
      return ids((await search(app, 'how do i')).body).filter((id) => id.startsWith('p')).length
    }
    expect(await order(10)).toBe(10)
    expect(await order(11)).toBeLessThan(10)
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
    // The model's documentation asks for this prefix on queries.
    expect(app.embedded.at(-1)).toBe('task: search result | query: automobile')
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

  it('finds a long message with every word, although a short one with a single word ranks higher', async () => {
    const app = deployment()
    const long = `${filler(300)} kubernetes ingress nginx timeout ${filler(300, 'more')}`
    await app.upload([chat('c1', [['Help', long], ['Thanks', 'nginx']]), ...Array.from({ length: 20 }, (_, n) => chat(`o${n}`, [['Hello', 'Good morning']]))])
    const { body } = await search(app, 'kubernetes nginx ingress timeout', '&threshold=0.9')
    expect(body.results).toMatchObject([{ id: 'c1', position: 1, score: null }])
  })

  it('finds a pasted text by its rare words, however many common ones surround them', async () => {
    const app = deployment()
    const words = filler(60, 'common')
    await app.upload([...Array.from({ length: 30 }, (_, n) => chat(`c${n}`, [['x', words]])), chat('rare', [['x', 'zyzzyva quokka']])])
    expect(ids((await search(app, `${filler(10, 'common')} zyzzyva quokka`, '&limit=50&threshold=1')).body)).toContain('rare')
  })

  it('puts a conversation that matches in both ways before one that matches in only one', async () => {
    const app = deployment()
    const id = (n: number) => `c${n}`
    await app.upload([
      chat('meaning', [['vehicle vehicle', 'vehicle']]),
      chat('both', [['car car', 'car wash']]),
      chat('keyword', [['x', `${filler(300)} car ${filler(300, id(1))}`]]),
    ])
    expect(ids((await search(app, 'car')).body)[0]).toBe('both')
  })

  it('keeps only matches by meaning that reach the threshold', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['car boat', 'tree house']])])
    expect((await search(app, 'automobile', '&threshold=0.2')).body.count).toBe(1)
    expect((await search(app, 'automobile', '&threshold=0.9')).body.count).toBe(0)
  })

  it('points to the message with the words when that match ranks as high as the one by meaning', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['Hello', 'nice weather'], ['What is it', 'zyzzyva']])])
    app.env.CONVERSATION_INDEX.query = async () => ({
      matches: [...app.conversationVectors.keys()].sort().map((id, n) => ({ id, score: 0.25 - n / 100 })) as never,
      count: 2,
    })
    const { body } = await search(app, 'zyzzyva', '&threshold=0.2')
    expect(body.results).toMatchObject([{ id: 'c1', position: 3, score: 0.25, text: 'zyzzyva' }])
  })

  it('does not match a changed conversation on its old content', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['boat', 'boat']])])
    app.index.upsert = async () => { throw new Error('VECTOR_UPSERT_ERROR') }
    await app.upload([chat('c1', [['bread', 'flour']], 2)])
    expect((await search(app, 'boat')).body.count).toBe(0)
    expect((await search(app, 'flour')).body.results).toMatchObject([{ id: 'c1', score: null }])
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
    expect((await search(app, 'giraffe')).body).toMatchObject({ count: 0, incomplete: false })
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

  it('encodes the ID in the link', async () => {
    const app = deployment()
    await app.upload([chat('a/b ü', [['car', 'car']])])
    expect((await search(app, 'car')).body.results[0].url).toBe('https://example.test/#/conversation/a%2Fb%20%C3%BC/0')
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

  it.each([
    ['accents', 'resume', `${filler(400)} résumé means 42. ${filler(400, 'more')}`, 'means 42'],
    ['an exact phrase', 'key is under the pot', `pot the under is key ${filler(400)} The key is under the pot, says 42.`, 'says 42'],
    ['the rare word', 'what is zyzzyva', `what is the plan ${filler(400)} zyzzyva means 42. ${filler(400, 'more')}`, 'means 42'],
  ])('picks the right part of a long message: %s', async (_name, question, text, answer) => {
    const app = deployment()
    await app.upload([chat('c1', [['Notes', text]]), ...Array.from({ length: 30 }, (_, n) => chat(`o${n}`, [['Other', 'what is the plan']]))])
    expect((await ask(app, question)).prompt).toContain(answer)
  })

  it('gives the model the passage it cites when the export has NUL characters', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['\0'.repeat(1600), 'x'], ['car car', 'car wash'], ['bread', 'flour'], ['bread', 'flour']])])
    const { body, prompt } = await ask(app, 'automobile')
    expect(body.sources).toMatchObject([{ id: 'c1', position: 2 }])
    expect(prompt).toContain('car wash')
  })

  it('uses the best 8 conversations', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 12 }, (_, n) => chat(`c${n}`, [['car', `car ${n}`]])))
    expect((await ask(app, 'car')).body.sources).toHaveLength(8)
  })

  it('takes the passage from the message it links to', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['Notes', `zyzzyva ${filler(400)}`], ['Meaning', 'zyzzyva means 42']])])
    const { body, prompt } = await ask(app, 'zyzzyva')
    expect(body.sources).toMatchObject([{ id: 'c1', position: 3 }])
    expect(prompt).toContain('means 42')
  })

  it('says when conversations may be missing, with an answer, without one and on failure', async () => {
    const app = deployment()
    const cars = Array.from({ length: 150 }, (): [string, string] => ['car', 'car'])
    await app.upload([chat('crowd', cars), chat('small', [['vehicle wash', 'vehicle day']])])
    expect((await ask(app, 'automobile')).body).toMatchObject({ sources: [{ id: 'crowd' }], incomplete: true })
    app.settings.textModel = () => { throw new Error('3040: busy') }
    expect(await ask(app, 'automobile')).toMatchObject({ status: 502, body: { incomplete: true } })
    app.db.sqlite.prepare('UPDATE conversation_chunks SET embedded = 0').all()
    expect((await ask(app, 'automobile')).body).toMatchObject({ sources: [], incomplete: true })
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

  it('returns at most 100 per page', async () => {
    const app = deployment()
    await app.upload(Array.from({ length: 105 }, (_, n) => chat(`c${n}`, [['x', 'y']])))
    const { body } = await app.call('/api/conversations?limit=500')
    expect(body.conversations).toHaveLength(100)
    expect(body.next_cursor).not.toBeNull()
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

  it('needs an API key on every route', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['car', 'car']])])
    for (const path of ['/api/search?q=x', '/api/conversations', '/api/conversations/c1', '/api/conversations/c1/similar', '/api/stats', '/api/health']) {
      expect((await app.call(path, undefined, 'ms_unknown')).status).toBe(401)
      expect((await app.call(path, undefined, '')).status).toBe(401)
    }
    expect((await app.call('/api/chat', { question: 'x' }, 'ms_unknown')).status).toBe(401)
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

  it('leaves out unrelated conversations, and links to the closest place with its average score', async () => {
    const app = deployment()
    await app.upload([chat('c1', [['car', 'car'], ['boat', 'boat']]), chat('c2', [['bread', 'bread'], ['boat', 'boat'], ['car car', 'car']]), chat('c3', [[filler(60, 'tree'), filler(60, 'leaf')]]), chat('near', [['car', 'bicycle']])])
    const { body } = await app.call('/api/conversations/c1/similar')
    expect(ids(body)).toEqual(['c2', 'near'])
    expect(body.results[0].score).toBeLessThanOrEqual(1)
    expect(body.results[0].position).toBe(2)
  })

  it('says when results may be missing', async () => {
    const app = deployment()
    const cars = Array.from({ length: 150 }, (): [string, string] => ['car', 'car'])
    await app.upload([chat('long', cars), chat('twin', cars), chat('new', [['car', 'car']])])
    expect((await app.call('/api/conversations/long/similar')).body.incomplete).toBe(true)
    app.db.sqlite.prepare("UPDATE conversation_chunks SET embedded = 0 WHERE conversation_key = (SELECT key FROM conversations WHERE id = 'new')").all()
    expect((await app.call('/api/conversations/new/similar')).body).toEqual({ results: [], incomplete: true })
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
