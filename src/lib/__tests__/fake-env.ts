import type { ApiKeyScope, Env, IngestionMessage } from '../types'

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

const CONVERSATION_MODEL = '@cf/google/embeddinggemma-2'

export interface FakeVector {
  id: string
  score: number
  metadata: Record<string, unknown>
  /** Upserted before the metadata index was created, so no filter matches it. */
  notInMetadataIndex?: boolean
}

type Row = Record<string, unknown>

export interface FakeEnvOptions {
  vectors?: FakeVector[]
  vectorizeDown?: boolean
  /** Vectorize returns matches from outside the filter. */
  filterIgnored?: boolean
  /** Every Workers AI call fails with this, embeddings included. */
  aiError?: string
  /** Replaces the text model's reply, or throws from it. */
  textModel?: (model: string, input: Record<string, unknown>) => unknown
  /** What D1 returns, for every query or per query. */
  rows?: Row[] | ((sql: string, params: unknown[]) => Row[])
  /** Objects in the upload bucket. */
  files?: Record<string, string>
  /** When they were uploaded. */
  uploadedAt?: Record<string, Date>
  kv?: Record<string, string>
  /** Upsert calls to the conversation index that fail, counted from 1. */
  failUpserts?: number[]
  /** Replaces the D1 fake that only returns `rows`. */
  db?: D1Database
  vars?: Partial<Env>
}

export interface FakeEnv {
  env: Env
  kv: Map<string, string>
  textCalls: Array<{ model: string; input: Record<string, unknown> }>
  /** SQL of every D1 `.run()`. */
  writes: string[]
  /** The values bound to each of `writes`. */
  writeParams: unknown[][]
  vectors: FakeVector[]
  /** The conversation index. */
  conversationVectors: Map<string, number[]>
  conversationMetadata: Map<string, Record<string, unknown>>
  /** Texts embedded for the conversation index. */
  embedded: string[]
  sent: IngestionMessage[]
  /** The delay of each message sent, in seconds. */
  delays: number[]
  nextDelivery: () => void
}

export const READ_KEY = 'ms_test_read'
export const MEMORY_KEY = 'ms_test_memory'
export const INGEST_KEY = 'ms_test_ingest'
export const ADMIN_KEY = 'ms_test_admin'

/** https://developers.cloudflare.com/vectorize/reference/metadata-filtering/ */
function matchesFilter(vector: FakeVector, filter?: VectorizeVectorMetadataFilter): boolean {
  if (!filter) return true
  if (JSON.stringify(filter).length >= 2048) throw new Error('VECTOR_QUERY_ERROR: filter too large')
  if (vector.notInMetadataIndex) return false
  return Object.entries(filter).every(([key, condition]) => {
    const allowed = (condition as { $in?: unknown[] }).$in ?? [condition]
    return allowed.includes(vector.metadata[key])
  })
}

/** Words the fake embedding model takes to mean the same. */
const MEANS: Record<string, string> = { automobile: 'car', vehicle: 'car', physician: 'doctor' }

/** Texts that share words point the same way. Like the real model, it ignores the task prefixes. */
function embedWords(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0)
  for (const word of text.replace(/^(task: search result \| query: |title: .* \| text: )/, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let hash = 7
    for (const char of MEANS[word] ?? word) hash = (hash * 31 + char.codePointAt(0)!) % 1_000_003
    vector[hash % dimensions]++
  }
  return vector
}

function cosine(a: number[], b: number[]): number {
  const dot = (x: number[], y: number[]) => x.reduce((sum, value, i) => sum + value * y[i], 0)
  return dot(a, b) / (Math.sqrt(dot(a, a) * dot(b, b)) || 1)
}

export function fakeEnv(options: FakeEnvOptions = {}): FakeEnv {
  const vectors = [...(options.vectors ?? [])]
  const kv = new Map<string, string>([
    [`apikey:${READ_KEY}`, keyRecord('read')],
    [`apikey:${MEMORY_KEY}`, keyRecord('memory')],
    [`apikey:${INGEST_KEY}`, keyRecord('ingest')],
    [`apikey:${ADMIN_KEY}`, keyRecord('admin')],
    ...Object.entries(options.kv ?? {}),
  ])
  let upserts = 0
  const conversationVectors = new Map<string, number[]>()
  const conversationMetadata: FakeEnv['conversationMetadata'] = new Map()
  const embedded: string[] = []
  const sent: IngestionMessage[] = []
  const textCalls: FakeEnv['textCalls'] = []
  const writes: string[] = []
  const lastPut = new Map<string, number>()
  const writeParams: unknown[][] = []

  const uploadedAt = (key: string) => options.uploadedAt?.[key] ?? new Date(Date.UTC(2026, 5, 1))
  const delays: number[] = []

  /** https://developers.cloudflare.com/kv/platform/limits/ */
  let kvCalls = 0
  const countKvCall = () => {
    if (++kvCalls > 1000) throw new Error('Too many API requests by single Worker invocation')
  }

  const env = {
    KV: {
      get: async (key: string) => {
        countKvCall()
        return kv.get(key) ?? null
      },
      // One write per second to a key. Only checked where the import writes.
      put: async (key: string, value: string) => {
        countKvCall()
        if (key.startsWith('upload:')) {
          if (Date.now() - (lastPut.get(key) ?? -Infinity) < 1000) throw new Error('KV PUT failed: 429 Too Many Requests')
          lastPut.set(key, Date.now())
        }
        kv.set(key, value)
      },
      delete: async (key: string) => {
        countKvCall()
        kv.delete(key)
      },
      list: async ({ prefix, limit = 1000, cursor }: KVNamespaceListOptions) => {
        countKvCall()
        // A real cursor says nothing about the keys, and only one that KV returned is valid.
        if (cursor && !cursor.startsWith('opaque=')) throw new Error('KV GET failed: 400 invalid cursor')
        const after = decodeURIComponent(cursor?.slice('opaque='.length) ?? '')
        const names = [...kv.keys()].filter((name) => name.startsWith(prefix ?? '') && name > after).sort()
        const keys = names.slice(0, limit).map((name) => ({ name }))
        return names.length > limit
          ? { keys, list_complete: false, cursor: `opaque=${encodeURIComponent(keys[limit - 1].name)}` }
          : { keys, list_complete: true }
      },
    },
    UPLOADS_BUCKET: {
      get: async (key: string, { range }: { range?: { offset: number } } = {}) => {
        const file = options.files?.[key]
        if (file === undefined) return null
        const bytes = new TextEncoder().encode(file)
        const offset = range?.offset ?? 0
        if (offset > 0 && offset >= bytes.length) throw new Error('get: The requested range is not satisfiable (10039)')
        return { size: bytes.length, uploaded: uploadedAt(key), body: new Response(bytes.slice(offset)).body }
      },
      head: async (key: string) => (options.files?.[key] === undefined ? null : { key, uploaded: uploadedAt(key) }),
      delete: async (keys: string | string[]) => {
        if ([keys].flat().length > 1000) throw new Error('delete: too many keys')
        for (const key of [keys].flat()) delete options.files?.[key]
      },
      // In the order of the keys, 1,000 at most. Two here, so that a test needs few files for a second page.
      list: async ({ prefix = '', cursor }: R2ListOptions) => {
        const keys = Object.keys(options.files ?? {}).filter((key) => key.startsWith(prefix) && key > (cursor ?? '')).sort()
        const page = keys.slice(0, 2)
        const objects = page.map((key) => ({ key, uploaded: uploadedAt(key) }))
        return keys.length > 2 ? { objects, truncated: true, cursor: page[1] } : { objects, truncated: false }
      },
    },
    AI: {
      run: async (model: string, input: Record<string, unknown>) => {
        if (options.aiError) throw new Error(options.aiError)
        if (model === EMBEDDING_MODEL) {
          return { data: (input.text as string[]).map(() => new Array(1024).fill(0.1)) }
        }
        if (model === CONVERSATION_MODEL) {
          const texts = input.input as string[]
          embedded.push(...texts)
          return { data: texts.map((text, index) => ({ index, embedding: embedWords(text, input.dimensions as number) })) }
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
      query: async (_vector: number[], query: VectorizeQueryOptions) => {
        if (options.vectorizeDown) throw new Error('VECTOR_QUERY_ERROR: internal detail')
        const topK = query.topK ?? 5
        const max = query.returnMetadata === 'all' ? MAX_TOP_K_WITH_METADATA : MAX_TOP_K
        if (!Number.isInteger(topK) || topK < 1) throw new Error(`VECTOR_QUERY_ERROR: topK ${topK}`)
        if (topK > max) throw new Error(`VECTOR_QUERY_ERROR: topK ${topK} exceeds ${max}`)
        const matches = vectors
          .filter((vector) => options.filterIgnored || matchesFilter(vector, query.filter))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK)
        return { matches, count: matches.length }
      },
      getByIds: async (ids: string[]) => {
        if (options.vectorizeDown) throw new Error('VECTOR_GET_ERROR: internal detail')
        return vectors
          .filter((v) => ids.includes(v.id))
          .map(({ id, metadata }) => ({ id, metadata, values: [0.1] }))
      },
      // A rewritten vector enters the metadata indexes that exist by then.
      upsert: async (items: Array<{ id: string; metadata: Record<string, unknown> }>) => {
        for (const { id, metadata } of items) {
          const known = vectors.find((v) => v.id === id)
          if (known) Object.assign(known, { metadata, notInMetadataIndex: false })
          else vectors.push({ id, metadata, score: 0.5 })
        }
      },
      deleteByIds: async (ids: string[]) => {
        for (let i = vectors.length - 1; i >= 0; i--) if (ids.includes(vectors[i].id)) vectors.splice(i, 1)
      },
    },
    CONVERSATION_INDEX: {
      upsert: async (items: VectorizeVector[]) => {
        if (options.failUpserts?.includes(++upserts)) throw new Error('VECTOR_UPSERT_ERROR')
        if (items.length > 1000) throw new Error('VECTOR_UPSERT_ERROR: too many vectors')
        for (const { id, values, metadata = {} } of items) {
          if (new TextEncoder().encode(id).length > 64) throw new Error('VECTOR_UPSERT_ERROR: id too long')
          if (values.length !== 512) throw new Error('VECTOR_UPSERT_ERROR: wrong dimensions')
          conversationVectors.set(id, values as number[])
          conversationMetadata.set(id, structuredClone(metadata))
        }
      },
      query: async (vector: number[], query: VectorizeQueryOptions) => {
        if (options.vectorizeDown) throw new Error('VECTOR_QUERY_ERROR: internal detail')
        const topK = query.topK ?? 5
        const max = query.returnValues || query.returnMetadata === 'all' ? MAX_TOP_K_WITH_METADATA : MAX_TOP_K
        if (topK > max) throw new Error(`VECTOR_QUERY_ERROR: topK ${topK} exceeds ${max}`)
        const matches = [...conversationVectors]
          .map(([id, values]) => ({ id, score: cosine(vector, values) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK)
        return { matches, count: matches.length }
      },
      getByIds: async (ids: string[]) => {
        if (options.vectorizeDown) throw new Error('VECTOR_GET_ERROR: internal detail')
        if (ids.length > 20) throw new Error('VECTOR_GET_ERROR: too many ids')
        return ids.flatMap((id) => (conversationVectors.has(id) ? [{ id, values: conversationVectors.get(id)! }] : []))
      },
      describe: async () => {
        if (options.vectorizeDown) throw new Error('VECTOR_DESCRIBE_ERROR: internal detail')
        return { vectorCount: conversationVectors.size, dimensions: 512 }
      },
      deleteByIds: async (ids: string[]) => ids.forEach((id) => conversationVectors.delete(id)),
    },
    MEMORY_READS: rateLimiter(60),
    MEMORY_WRITES: rateLimiter(30),
    INGESTION_QUEUE: {
      send: async (message: IngestionMessage, { delaySeconds = 0 }: QueueSendOptions = {}) => {
        if (delaySeconds > 86_400) throw new Error('Queue delay too long')
        delays.push(delaySeconds)
        if (JSON.stringify(message).length > 128_000) throw new Error('Queue message too large')
        sent.push(structuredClone(message))
      },
    },
    DB: options.db ?? {
      prepare: (sql: string) => {
        let params: unknown[] = []
        const rows = () =>
          typeof options.rows === 'function' ? options.rows(sql, params) : (options.rows ?? [])
        const statement = {
          bind: (...values: unknown[]) => {
            params = values
            return statement
          },
          all: async () => ({ results: rows() }),
          first: async () => rows()[0] ?? null,
          run: async () => {
            writes.push(sql)
            writeParams.push(params)
            return { success: true }
          },
        }
        return statement
      },
    },
    ...options.vars,
  } as unknown as Env

  /** A new Worker run. The queue delivers a message again later, not within the same second. */
  const nextDelivery = () => {
    lastPut.clear()
    kvCalls = 0
  }

  return { env, kv, textCalls, writes, writeParams, vectors, conversationVectors, conversationMetadata, embedded, sent, delays, nextDelivery }
}

/** Counts each key by itself, within one minute that never ends. */
function rateLimiter(limit: number) {
  const calls = new Map<string, number>()
  return {
    limit: async ({ key }: { key: string }) => {
      if (typeof key !== 'string') throw new Error('RateLimit: key must be a string')
      calls.set(key, (calls.get(key) ?? 0) + 1)
      return { success: calls.get(key)! <= limit }
    },
  }
}

/** OpenAI-style reply, the documented output of gemma-4-26b-a4b-it. */
export function choices(content: string | null, extra: Record<string, unknown> = {}) {
  return { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content, ...extra } }] }
}

const background: Promise<unknown>[] = []
/** Waits for what requests left running with `waitUntil`. */
export const backgroundWork = () => Promise.all(background.splice(0))

export const fakeContext = {
  waitUntil: (promise: Promise<unknown>) => void background.push(promise),
  passThroughOnException: () => undefined,
  props: {},
} as unknown as ExecutionContext

function keyRecord(scope: ApiKeyScope): string {
  return JSON.stringify({ name: scope, scope, createdAt: '2026-01-01T00:00:00Z', lastUsedAt: null, revoked: false })
}
