import { searchConversations } from './conversation-search'
import { generateQueryEmbedding } from './embeddings'
import { wordsOf } from './keyword-search'
import { MemoryInputError, parseNamespace } from './memory-input'
import { MemoryStore, type Memory } from './memory-store'
import { SearchFailedError } from './search-error'
import { DEFAULT_THRESHOLD, toResult } from './search-result'
import type { Env } from './types'
import { NOT_SEARCHABLE_YET } from './v2-store'
import { VectorStore } from './vectorize'

/**
 * One search over everything MindSpring holds, for agents. contracts/memory.json has
 * the format of the reply: clients depend on it, so fields are only ever added.
 */

export const STORES = ['memory', 'history', 'notebooks'] as const
export type StoreName = (typeof STORES)[number]

const MAX_QUERY = 1_000
const DEFAULT_LIMIT = 8
const MAX_LIMIT = 20
/** Texts from history and notebooks are cut to this. */
const EXCERPT = 500
/** Notebooks use another embedding model, which gives unrelated texts a higher score too. Chosen by hand, not measured. */
const NOTEBOOK_THRESHOLD = 0.5
/** With this many words, finding no memory can be because of the words. */
const LONG_QUERY = 3
/** As in the search of conversations: how fast a lower rank loses weight. */
const RRF_K = 60

export interface MemorySearch {
  query: string | null
  namespace?: string
  stores: StoreName[]
  limit: number
}

export interface FoundItem {
  ref: string
  from: StoreName
  title: string
  text: string
  /** When it was written, or when the conversation started. Null if that is not known. */
  date: string | null
  /** There is more to read than `text`. */
  more: boolean
  namespace?: string
  key?: string | null
  kind?: string
  written_by?: string
  /** Opens the conversation on the web page. */
  url?: string
}

export interface SearchReply {
  ok: true
  count: number
  results: FoundItem[]
  /** `failed` is not the same as finding nothing. */
  searched: Record<StoreName, 'ok' | 'failed' | 'skipped'>
  /** Something may be missing from the results. */
  incomplete: boolean
  note?: string
}

interface Found {
  items: FoundItem[]
  incomplete?: boolean
  note?: string
}

export function parseMemorySearch(input: { query?: unknown; namespace?: unknown; in?: unknown; limit?: unknown }): MemorySearch {
  const { query = '', limit = DEFAULT_LIMIT, in: stores = STORES } = input
  if (typeof query !== 'string') throw new MemoryInputError('The query has to be text.')
  if (query.length > MAX_QUERY) throw new MemoryInputError(`The query has ${query.length} characters. It holds at most ${MAX_QUERY}.`)
  if (!Number.isInteger(limit) || (limit as number) < 1) throw new MemoryInputError('`limit` has to be a positive integer.')
  if (!Array.isArray(stores) || stores.length === 0 || stores.some((store) => !STORES.includes(store))) {
    throw new MemoryInputError(`\`in\` has to be one or more of: ${STORES.join(', ')}.`)
  }
  const text = query.trim() || null
  if (!text && !stores.includes('memory')) throw new MemoryInputError('Without a query, only the newest memories can be listed.')
  return {
    query: text,
    namespace: input.namespace === undefined ? undefined : parseNamespace(input.namespace),
    // Each once, and always in this order.
    stores: text ? STORES.filter((store) => stores.includes(store)) : ['memory'],
    limit: Math.min(limit as number, MAX_LIMIT),
  }
}

/** Throws a SearchFailedError if no store could be searched. */
export async function searchAll(search: MemorySearch, env: Env, origin: string): Promise<SearchReply> {
  const run: Record<StoreName, () => Promise<Found>> = {
    memory: () => searchMemories(search, env),
    history: () => searchHistory(search, env, origin),
    notebooks: () => searchNotebooks(search, env),
  }
  const searched: SearchReply['searched'] = { memory: 'skipped', history: 'skipped', notebooks: 'skipped' }
  const found = await Promise.all(
    search.stores.map(async (store): Promise<Found> => {
      try {
        const result = await run[store]()
        searched[store] = 'ok'
        return result
      } catch (err) {
        searched[store] = 'failed'
        console.error(`Searching ${store} failed:`, err instanceof SearchFailedError ? err.cause : err)
        return { items: [], incomplete: true }
      }
    })
  )
  const states = Object.values(searched)
  if (!states.includes('ok')) {
    throw new SearchFailedError('no store could be searched', 'The search did not run, so this does not mean that nothing matches. Try again.')
  }

  // The first of each list, then the second: scores of different stores cannot be compared.
  const results = found
    .flatMap(({ items }) => items.map((item, i) => ({ item, rank: 1 / (RRF_K + i + 1) })))
    .sort((a, b) => b.rank - a.rank)
    .slice(0, search.limit)
    .map(({ item }) => item)
  const note = found.flatMap((part) => part.note ?? []).join(' ')
  return {
    ok: true,
    count: results.length,
    results,
    searched,
    incomplete: found.some((part) => part.incomplete),
    ...(note ? { note } : {}),
  }
}

function database(env: Env): D1Database {
  if (!env.DB) throw new Error('The D1 binding DB is required to search')
  return env.DB
}

async function searchMemories({ query, namespace, limit }: MemorySearch, env: Env): Promise<Found> {
  const store = new MemoryStore(database(env))
  const memories = query ? await store.search(query, limit, namespace) : (await store.list({ namespace, retired: false, limit })).results
  // Every missing word counts against a match, and questions have many.
  const note = query && memories.length === 0 && wordsOf(query).length >= LONG_QUERY ? 'Memories: none has enough of these words. Try one or two keywords.' : undefined
  return { items: memories.map(fromMemory), note }
}

const fromMemory = ({ ref, title, text, written_at, more, namespace, key, kind, written_by }: Memory): FoundItem => ({
  ref,
  from: 'memory',
  title,
  text,
  date: written_at,
  more,
  namespace,
  key,
  kind,
  written_by,
})

async function searchHistory({ query, limit }: MemorySearch, env: Env, origin: string): Promise<Found> {
  const { results, incomplete } = await searchConversations(query!, limit, DEFAULT_THRESHOLD, env)
  const items = results.map((hit): FoundItem => ({
    ref: `conversation:${hit.id}@${hit.position}`,
    from: 'history',
    title: hit.title,
    text: hit.text.slice(0, EXCERPT),
    date: toDate(hit.create_time),
    more: true,
    url: toResult(hit, origin).url,
  }))
  return { items, incomplete }
}

async function searchNotebooks({ query, limit }: MemorySearch, env: Env): Promise<Found> {
  const { results: notebooks } = await database(env)
    .prepare('SELECT id, EXISTS (SELECT 1 FROM chunks WHERE notebook_id = notebooks.id) AS filled FROM notebooks WHERE deleted_at IS NULL')
    .all<{ id: string; filled: number }>()
  const ids = notebooks.filter(({ filled }) => filled).map(({ id }) => id)
  if (ids.length === 0) return { items: [] }
  const { results, matched } = await new VectorStore(env).searchNotebooks(await generateQueryEmbedding(query!, env), ids, limit, NOTEBOOK_THRESHOLD)
  // Without a match at any score, Vectorize does not know the content yet.
  if (matched === 0) return { items: [], incomplete: true, note: `Notebooks: ${NOT_SEARCHABLE_YET}` }
  const items = results.map(({ id, title, text, create_time }): FoundItem => ({
    ref: `notebook:${id}`,
    from: 'notebooks',
    title,
    text: text.slice(0, EXCERPT),
    date: toDate(create_time),
    more: text.length > EXCERPT,
  }))
  return { items }
}

/** The last moment that a Date can hold. */
const MAX_SECONDS = 8.64e12
/** Zero stands for a time that the export did not have. */
const toDate = (seconds: number) => (seconds > 0 && seconds <= MAX_SECONDS ? new Date(seconds * 1000).toISOString() : null)
