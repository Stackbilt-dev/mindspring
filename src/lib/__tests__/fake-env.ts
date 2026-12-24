import type { ApiKeyScope, Env } from '../types'

/**
 * In-memory stand-ins for the Cloudflare bindings. They enforce the documented
 * platform limits the code depends on, so a test cannot pass on a call that
 * Cloudflare would reject.
 */

/** https://developers.cloudflare.com/vectorize/platform/limits/ */
const MAX_TOP_K_WITH_METADATA = 50
const MAX_TOP_K = 100

/** https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/ */
const RETIRED_MODELS = new Set(['@cf/deepseek-ai/deepseek-r1-distill-qwen-32b'])
const EMBEDDING_MODEL = '@cf/baai/bge-large-en-v1.5'

export const MODEL_WITH_CHOICES = '@cf/google/gemma-4-26b-a4b-it'
export const MODEL_WITH_RESPONSE = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'

export interface FakeVector {
  id: string
  score: number
  metadata: Record<string, unknown>
}

export interface FakeEnvOptions {
  vectors?: FakeVector[]
  /** Every Workers AI call fails with this, embeddings included. */
  aiError?: string
  /** Replaces the text model's reply, or throws from it. */
  textModel?: (model: string, input: Record<string, unknown>) => unknown
  /** Rows every D1 `.all()` returns. */
  rows?: Array<Record<string, unknown>>
  vars?: Partial<Env>
}

export interface FakeEnv {
  env: Env
  kv: Map<string, string>
  textCalls: Array<{ model: string; input: Record<string, unknown> }>
  /** SQL of every D1 `.run()`. */
  writes: string[]
}

export const READ_KEY = 'ms_test_read'

export function fakeEnv(options: FakeEnvOptions = {}): FakeEnv {
  const kv = new Map<string, string>([[`apikey:${READ_KEY}`, keyRecord('read')]])
  const textCalls: FakeEnv['textCalls'] = []
  const writes: string[] = []

  const env = {
    KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
    },
    AI: {
      run: async (model: string, input: Record<string, unknown>) => {
        if (options.aiError) throw new Error(options.aiError)
        if (model === EMBEDDING_MODEL) {
          return { data: (input.text as string[]).map(() => new Array(1024).fill(0.1)) }
        }
        textCalls.push({ model, input })
        if (RETIRED_MODELS.has(model)) {
          throw new Error(`5028: ${model} was deprecated on 2026-11-20.`)
        }
        if (options.textModel) return options.textModel(model, input)
        if (model === MODEL_WITH_CHOICES) return choices('An answer.')
        if (model === MODEL_WITH_RESPONSE) return { response: 'An answer.' }
        throw new Error(`5007: No such model ${model} or task`)
      },
    },
    VECTORIZE: {
      query: async (_vector: number[], query: { topK?: number; returnMetadata?: string }) => {
        const topK = query.topK ?? 5
        const max = query.returnMetadata === 'all' ? MAX_TOP_K_WITH_METADATA : MAX_TOP_K
        if (topK > max) throw new Error(`VECTOR_QUERY_ERROR: topK ${topK} exceeds ${max}`)
        const matches = [...(options.vectors ?? [])]
          .sort((a, b) => b.score - a.score)
          .slice(0, topK)
        return { matches, count: matches.length }
      },
    },
    DB: {
      prepare: (sql: string) => {
        const statement = {
          bind: () => statement,
          all: async () => ({ results: options.rows ?? [] }),
          first: async () => options.rows?.[0] ?? null,
          run: async () => {
            writes.push(sql)
            return { success: true }
          },
        }
        return statement
      },
    },
    ...options.vars,
  } as unknown as Env

  return { env, kv, textCalls, writes }
}

/** OpenAI-style reply, the documented output of gemma-4-26b-a4b-it. */
export function choices(content: string | null, extra: Record<string, unknown> = {}) {
  return { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content, ...extra } }] }
}

export const fakeContext = {
  waitUntil: (promise: Promise<unknown>) => void promise,
  passThroughOnException: () => undefined,
  props: {},
} as unknown as ExecutionContext

function keyRecord(scope: ApiKeyScope): string {
  return JSON.stringify({ name: scope, scope, createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null, revoked: false })
}
