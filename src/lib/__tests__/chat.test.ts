import { describe, expect, it, vi } from 'vitest'
import wranglerToml from '../../../wrangler.toml?raw'
import worker from '../../index'
import { DEFAULT_CHAT_MODEL } from '../generate'
import { chat, deployment } from './deployment'
import {
  MODEL_WITH_CHOICES,
  MODEL_WITH_RESPONSE,
  INGEST_KEY,
  READ_KEY,
  choices,
  fakeContext,
  fakeEnv,
  type FakeEnvOptions,
} from './fake-env'

const RETIRED = '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b'
const source = { id: 'c1', title: 'Garden plans', score: expect.any(Number), position: 0, url: 'https://example.test/#/conversation/c1/0' }
const notebookVectors = [
  {
    id: 'k1',
    score: 0.8,
    metadata: { id: 'k1', title: 'Garden notes', text_preview: 'Tomatoes  need\nsun.', notebook_id: 'n' },
  },
]
const rows = [{ id: 'n' }]

async function post(path: string, body: unknown, options: FakeEnvOptions) {
  const fake = fakeEnv(options)
  const res = await worker.fetch(
    new Request(`https://example.test${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${path.endsWith('/artifacts') ? INGEST_KEY : READ_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    fake.env,
    fakeContext
  )
  const text = await res.text()
  return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text, ...fake }
}

async function ask({ vars, ...options }: FakeEnvOptions = {}, body: object = { question: 'What did I plan?' }) {
  const app = deployment()
  await app.upload([chat('c1', [['What did I plan?', 'Tomatoes need sun.']], 1, 'Garden plans')])
  Object.assign(app.settings, options)
  Object.assign(app.env, vars)
  return { ...app, ...(await app.call('/api/chat', body)) }
}
const askNotebook = (options: FakeEnvOptions = {}) =>
  post('/api/v2/workspaces/w/notebooks/n/chat', { message: 'What did I plan?' }, { vectors: notebookVectors, rows, ...options })

describe('POST /api/chat', () => {
  it('answers with a current model by default', async () => {
    const res = await ask()
    expect(res.status).toBe(200)
    expect(res.body.answer).toBe('An answer.')
    expect(res.body.sources).toEqual([source])
    expect(res.textCalls[0].model).toBe(MODEL_WITH_CHOICES)
  })

  it('sends the last 8 messages, the question and a response limit', async () => {
    const history = Array.from({ length: 10 }, (_, n) => ({ role: n % 2 ? 'assistant' : 'user', content: `m${n}` }))
    const { textCalls } = await ask({}, { question: 'What did I plan now?', history })
    const { messages, max_tokens } = textCalls[0].input as { messages: Array<{ content: string }>; max_tokens: number }
    expect(messages.slice(1).map((m) => m.content)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'What did I plan now?'])
    expect(max_tokens).toBe(4096)
  })

  it('deploys with the same model the code falls back to', () => {
    expect(wranglerToml).toContain(`CHAT_MODEL = "${DEFAULT_CHAT_MODEL}"`)
  })

  it('uses CHAT_MODEL, and reads the older { response } reply', async () => {
    const res = await ask({ vars: { CHAT_MODEL: MODEL_WITH_RESPONSE } })
    expect(res.body.answer).toBe('An answer.')
    expect(res.textCalls[0].model).toBe(MODEL_WITH_RESPONSE)
  })

  it('names a retired model and still returns the search results', async () => {
    const res = await ask({ vars: { CHAT_MODEL: RETIRED } })
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('model_retired')
    expect(res.body.error).toContain(RETIRED)
    expect(res.body.error).toContain('CHAT_MODEL')
    expect(res.body.sources).toEqual([source])
  })

  it.each([
    ['5007: No such model x or task', 'model_retired'],
    ['3042: The model name is invalid', 'model_retired'],
    ['3036: You have used up your daily free allocation', 'ai_quota_exceeded'],
    ['4006: you have used up your daily free allocation of 10,000 neurons', 'ai_quota_exceeded'],
    ['3040: Capacity temporarily exceeded, please try again.', 'ai_busy'],
    ['3007: Request timeout', 'ai_busy'],
    ['3008: Request was aborted', 'ai_busy'],
    ['5016: Users need to agree to the model terms', 'model_not_available'],
    ['5018: The account is not allowed to access this model', 'model_not_available'],
    ['3041: The account is not allowed for private models', 'model_not_available'],
    ['5035: This model requires a Workers Paid plan', 'model_not_available'],
    ['something internal at 10.0.0.1:5028', 'model_error'],
  ])('maps "%s" to %s without leaking it', async (message, code) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await ask({
      textModel: () => {
        throw new Error(message)
      },
    })
    expect(res.status).toBe(502)
    expect(res.body.code).toBe(code)
    expect(JSON.stringify(res.body)).not.toContain(message)
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })

  it.each([
    ['no text', choices('')],
    ['null text with reasoning only', choices(null, { reasoning: 'thinking...' })],
    ['only a reasoning block', { response: '<think>thinking...</think>\n' }],
    ['a reasoning block that never ends', { response: '<think>thinking...' }],
    ['no choices', { choices: [] }],
    ['nothing', undefined],
  ])('reports an empty response: %s', async (_name, reply) => {
    const res = await ask({ textModel: () => reply })
    expect(res.status).toBe(502)
    expect(res.body.code).toBe('empty_response')
    expect(res.body.sources).toHaveLength(1)
  })

  it.each([
    ['3036: You have used up your daily free allocation', 'ai_quota_exceeded'],
    ['4006: you have used up your daily free allocation of 10,000 neurons', 'ai_quota_exceeded'],
    ['5028: The model was deprecated', 'model_retired'],
  ])('reports "%s" when the embedding call already fails', async (aiError, code) => {
    const res = await ask({ aiError })
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ code, sources: [] })
    expect(JSON.stringify(res.body)).not.toMatch(/chat model|CHAT_MODEL|daily free/)
  })

  it('says when an answer was cut off at the response limit', async () => {
    const reply = (content: string | null) => ({ choices: [{ message: { content }, finish_reason: 'length' }] })
    const partial = await ask({ textModel: () => reply('Tomatoes and') })
    expect(partial.body.answer).toMatch(/^Tomatoes and\n\n.*cut off/)
    const nothing = await ask({ textModel: () => reply(null) })
    expect(nothing.body).toMatchObject({ code: 'empty_response', error: expect.stringContaining('narrower') })
  })
})

describe('POST notebook artifact', () => {
  const build = (options: FakeEnvOptions = {}) =>
    post('/api/v2/workspaces/w/notebooks/n/artifacts', { template: 'briefing_doc' }, { rows, ...options })

  it('saves a generated artifact', async () => {
    const res = await build()
    expect(res.status).toBe(201)
    expect(res.body.content).toBe('An answer.')
    expect(res.writes.filter((sql) => sql.includes('INTO artifacts'))).toHaveLength(1)
  })

  it('saves nothing and gives the reason when the model fails', async () => {
    const res = await build({ vars: { CHAT_MODEL: RETIRED } })
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ code: 'model_retired', error: expect.stringContaining(RETIRED) })
    expect(res.writes).toEqual([])
  })
})
describe('POST notebook chat', () => {
  it('answers with citations', async () => {
    const res = await askNotebook()
    expect(res.body.response).toBe('An answer.')
    expect(res.body.error).toBeUndefined()
    expect(res.body.citations).toHaveLength(1)
  })

  it('says why the model failed and shows readable excerpts', async () => {
    const res = await askNotebook({ vars: { CHAT_MODEL: RETIRED } })
    expect(res.status).toBe(200)
    expect(res.body.error).toMatchObject({ code: 'model_retired' })
    expect(res.body.response).not.toContain('temporarily unavailable')
    expect(res.body.response).toContain(RETIRED)
    expect(res.body.response).toContain('\n1. Garden notes: Tomatoes need sun.')
    expect(res.body.citations).toHaveLength(1)
  })
})
