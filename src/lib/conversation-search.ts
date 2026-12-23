import { chunkMessages } from './chunk'
import { embedQuery } from './conversation-embeddings'
import { ConversationReader } from './conversation-reader'
import { conversationKey, parseVectorId, vectorId, type ChunkRef } from './conversation-store'
import { foldedWordsOf, searchPhrase, searchWords, wordsOf, type KeywordMatch, type WordWeights } from './keyword-search'
import { AiModelError } from './ai-error'
import { SearchFailedError } from './search-error'
import type { ConversationHit, Env } from './types'

/** Most matches Vectorize returns without metadata. A long conversation can fill many. */
const MAX_MATCHES = 100
/** Standard constant of reciprocal rank fusion: how fast a lower rank loses weight. */
const RRF_K = 60
/** A phrase this long, found in this few conversations, is what the user is looking for. */
const PHRASE_WORDS = 3
const RARE_PHRASE_CONVERSATIONS = 10
const SIMILAR_SAMPLES = 5
const MIN_SIMILARITY = 0.2

/** The best place in one conversation, from one of the lists that get merged. */
interface Match {
  key: string
  position: number
  score: number | null
  /** Set when the place was found by meaning. */
  chunk?: { n: number; preview: string }
  /** Set when it was found by keyword: the row, the FTS5 query, and the phrase if that matched. */
  text?: { rowid: number; query: string; phrase?: string }
}

export interface SearchOutcome {
  results: ConversationHit[]
  /** Chunks of a few conversations filled the vector search, so others may be missing. */
  incomplete: boolean
}

/** Search by meaning and by keyword, one result per conversation, best first. */
export async function searchConversations(
  query: string,
  limit: number,
  threshold: number,
  env: Env
): Promise<SearchOutcome> {
  return reportFailure(async () => {
    const { matches, incomplete } = await findMatches(query, limit, threshold, env)
    return { results: await toHits(matches, env), incomplete }
  })
}

/** Like searchConversations, with the passage that matched in full, for the chat model. */
export async function searchPassages(
  query: string,
  limit: number,
  threshold: number,
  env: Env
): Promise<SearchOutcome> {
  return reportFailure(async () => {
    const { matches, weights, incomplete } = await findMatches(query, limit, threshold, env)
    const results = await toHits(matches, env)
    // One at a time, so that memory holds one conversation.
    for (const hit of results) {
      const match = matches.find((m) => m.key === hit.key)!
      hit.text = (await readPassage(hit, match, weights, env)) ?? hit.text
    }
    return { results, incomplete }
  })
}

/** Conversations that share topics with this one, using the vectors it already has. */
export async function similarConversations(id: string, limit: number, env: Env): Promise<SearchOutcome> {
  return reportFailure(async () => {
    const own = await conversationKey(id)
    const { results: chunks } = await database(env)
      .prepare('SELECT conversation_key, n FROM conversation_chunks WHERE conversation_key = ? AND embedded = 1 ORDER BY n')
      .bind(own)
      .all<ChunkRef>()
    const step = Math.max(chunks.length / SIMILAR_SAMPLES, 1)
    const samples = chunks.filter((_, i) => Math.floor(i / step) !== Math.floor((i - 1) / step))
    if (samples.length === 0) return { results: [], incomplete: true }

    const vectors = await env.CONVERSATION_INDEX.getByIds(samples.map(vectorId))
    const lists = await Promise.all(vectors.map((v) => queryVectors([...v.values], MIN_SIMILARITY, env)))
    const totals = new Map<string, { match: Match; total: number }>()
    for (const { matches } of lists) {
      for (const match of matches) {
        if (match.key === own) continue
        const known = totals.get(match.key)
        if (!known) totals.set(match.key, { match, total: match.score! })
        else {
          known.total += match.score!
          if (match.score! > known.match.score!) known.match = match
        }
      }
    }
    const best = [...totals.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, limit)
      .map(({ match, total }) => ({ ...match, score: total / vectors.length }))
    const incomplete = best.length < limit && (vectors.length === 0 || lists.some((list) => list.full))
    return { results: await toHits(best, env), incomplete }
  })
}

async function findMatches(query: string, limit: number, threshold: number, env: Env) {
  const db = database(env)
  const [byMeaning, { matches: byWords, weights }, byPhrase] = await Promise.all([
    embedQuery(query, env).then((vector) => queryVectors(vector, threshold, env)),
    searchWords(query, db),
    wordsOf(query).length >= PHRASE_WORDS ? searchPhrase(query, db) : [],
  ])

  const merged = new Map<string, Match & { rank: number; best: number }>()
  /** The list where a conversation ranks highest decides which place to show; on a tie, the earlier list. */
  const add = (list: Match[], best = (i: number) => i) =>
    list.forEach((match, i) => {
      const known = merged.get(match.key)
      const rank = (known?.rank ?? 0) + 1 / (RRF_K + i + 1)
      const score = match.score ?? known?.score ?? null
      const place = known && known.best <= best(i) ? known : { ...match, best: best(i) }
      merged.set(match.key, { ...place, rank, score })
    })
  add(byPhrase.map((match) => fromKeyword(match, query)), () => -1)
  add(byWords.map((match) => fromKeyword(match)))
  add(byMeaning.matches)

  const exact = new Set(byPhrase.length <= RARE_PHRASE_CONVERSATIONS ? byPhrase.map((m) => m.key) : [])
  const matches = [...merged.values()]
    .sort((a, b) => Number(exact.has(b.key)) - Number(exact.has(a.key)) || b.rank - a.rank)
    .slice(0, limit)
  return { matches, weights, incomplete: matches.length < limit && byMeaning.full }
}

const fromKeyword = ({ key, position, rowid, query }: KeywordMatch, phrase?: string): Match => ({
  key,
  position,
  score: null,
  text: { rowid, query, phrase },
})

/** The best chunk of each conversation, best first. */
async function queryVectors(vector: number[], threshold: number, env: Env): Promise<{ matches: Match[]; full: boolean }> {
  const { matches: found } = await env.CONVERSATION_INDEX.query(vector, { topK: MAX_MATCHES })
  const near = found.filter((match) => match.score >= threshold)
  const refs = near.map((match) => ({ ...parseVectorId(match.id), score: match.score }))

  // Deleting a vector takes effect with a delay, so a match can be a chunk that is gone.
  // One that is not `embedded` has new text, and its vector may still be of the old text.
  const { results: rows } = await database(env)
    .prepare(
      `SELECT c.conversation_key, c.n, c.first_position, c.preview FROM json_each(?) AS ref
       JOIN conversation_chunks c ON c.conversation_key = ref.value ->> 0 AND c.n = ref.value ->> 1
       WHERE c.embedded = 1 AND c.conversation_key IN (SELECT key FROM conversations)`
    )
    .bind(JSON.stringify(refs.map((ref) => [ref.conversation_key, ref.n])))
    .all<ChunkRef & { first_position: number; preview: string }>()
  const stored = new Map(rows.map((row) => [vectorId(row), row]))

  const best = new Map<string, Match>()
  for (const ref of refs) {
    const row = stored.get(vectorId(ref))
    if (!row || best.has(ref.conversation_key)) continue
    best.set(ref.conversation_key, {
      key: ref.conversation_key,
      position: row.first_position,
      score: ref.score,
      chunk: { n: ref.n, preview: row.preview },
    })
  }
  return { matches: [...best.values()], full: near.length === MAX_MATCHES }
}

async function toHits(matches: Match[], env: Env): Promise<ConversationHit[]> {
  if (matches.length === 0) return []
  const db = database(env)
  const { results: rows } = await db
    .prepare('SELECT key, id, title, source, create_time FROM conversations WHERE key IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(matches.map((m) => m.key)))
    .all<{ key: string; id: string; title: string; source: 'gpt' | 'claude'; create_time: number }>()
  const conversations = new Map(rows.map((row) => [row.key, row]))

  const snippets = new Map<number, string>()
  for (const query of new Set(matches.flatMap((m) => (m.text ? [m.text.query] : [])))) {
    const rowids = matches.flatMap((m) => (m.text?.query === query ? [m.text.rowid] : []))
    const { results } = await db
      .prepare(
        `SELECT rowid, snippet(messages_fts, 0, '', '', '…', 48) AS text FROM messages_fts
         WHERE messages_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))`
      )
      .bind(query, JSON.stringify(rowids))
      .all<{ rowid: number; text: string }>()
    results.forEach((row) => snippets.set(row.rowid, row.text.slice(0, 500)))
  }

  return matches.flatMap(({ key, position, score, chunk, text }) => {
    const conversation = conversations.get(key)
    if (!conversation) return [] // Replaced or deleted since the first query
    return [{ ...conversation, position, score, text: chunk?.preview ?? snippets.get(text!.rowid) ?? '' }]
  })
}

/** The text of the chunk a match stands for. Only its preview is stored. */
async function readPassage(hit: ConversationHit, match: Match, weights: WordWeights, env: Env): Promise<string | undefined> {
  const conversation = await new ConversationReader(database(env)).get(hit.id)
  const chunks = chunkMessages(conversation?.messages ?? [])
  if (!match.text) return chunks[match.chunk!.n]?.text

  // A long message spans chunks: take the one with the phrase, or with most of the query.
  const phrase = match.text.phrase && foldedWordsOf(match.text.phrase).join(' ')
  const value = (text: string) => {
    const words = foldedWordsOf(text)
    if (phrase && ` ${words.join(' ')} `.includes(` ${phrase} `)) return Infinity
    return [...new Set(words)].reduce((sum, word) => sum + (weights.get(word) ?? 0), 0)
  }
  return chunks
    .filter((c) => c.first_position <= match.position && match.position <= c.last_position)
    .map(({ text }) => ({ text, value: value(text) }))
    .reduce<{ text: string; value: number } | undefined>((a, b) => (a && a.value >= b.value ? a : b), undefined)?.text
}

function database(env: Env): D1Database {
  if (!env.DB) throw new Error('The D1 binding DB is required to search conversations')
  return env.DB
}

async function reportFailure<T>(search: () => Promise<T>): Promise<T> {
  try {
    return await search()
  } catch (err) {
    throw err instanceof AiModelError ? err : new SearchFailedError(err)
  }
}
