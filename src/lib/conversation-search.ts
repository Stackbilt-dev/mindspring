import { chunkMessages } from './chunk'
import { embedQuery } from './conversation-embeddings'
import { ConversationReader } from './conversation-reader'
import { conversationKey, parseVectorId, vectorId, type ChunkRef } from './conversation-store'
import { AiModelError } from './ai-error'
import { SearchFailedError } from './search-error'
import type { ConversationHit, Env } from './types'

/** Most matches Vectorize returns without metadata. A long conversation can fill many. */
const MAX_MATCHES = 100
const KEYWORD_CONVERSATIONS = 100
const MAX_WORDS = 32
/**
 * Share of the query that a message must contain to be a keyword match, where a rare
 * word weighs more than a common one. Without it, "what do giraffes eat" finds every
 * message with "what" or "do". Chosen by hand, not measured on real history.
 */
const MIN_WORD_WEIGHT = 1 / 3
/** Standard constant of reciprocal rank fusion: how fast a lower rank loses weight. */
const RRF_K = 60
/** A phrase this long, found in this few conversations, is what the user is looking for. */
const PHRASE_WORDS = 3
const RARE_PHRASE_CONVERSATIONS = 10
const SIMILAR_SAMPLES = 5

/** The best place in one conversation, from one of the lists that get merged. */
interface Match {
  key: string
  position: number
  score: number | null
  /** Set when found by meaning. */
  chunk?: { n: number; preview: string }
  /** Set when found by keyword: the row and the query that matched it. */
  text?: { rowid: number; query: string }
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
    const { matches, incomplete } = await findMatches(query, limit, threshold, env)
    const results = await toHits(matches, env)
    const words = wordsOf(query)
    // One at a time, so that memory holds one conversation.
    for (const hit of results) {
      const match = matches.find((m) => m.key === hit.key)!
      hit.text = (await readPassage(hit, match, words, env)) ?? hit.text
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
    const lists = await Promise.all(vectors.map((v) => queryVectors([...v.values], 0, env)))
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
  const words = wordsOf(query)
  const phrase = words.length >= PHRASE_WORDS ? quote(query) : null
  const [byMeaning, byWords, byPhrase] = await Promise.all([
    embedQuery(query, env).then((vector) => queryVectors(vector, threshold, env)),
    queryWords([...new Set(words)].slice(0, MAX_WORDS).map(quote), env),
    phrase ? queryText(phrase, env) : [],
  ])

  // Where one conversation is in several lists, the first list decides which place to show.
  const merged = new Map<string, Match & { rank: number }>()
  for (const list of [byPhrase, byMeaning.matches, byWords]) {
    list.forEach((match, i) => {
      const known = merged.get(match.key)
      const rank = 1 / (RRF_K + i + 1)
      if (known) {
        known.rank += rank
        known.score ??= match.score
      } else merged.set(match.key, { ...match, rank })
    })
  }
  const exact = new Set(byPhrase.length <= RARE_PHRASE_CONVERSATIONS ? byPhrase.map((m) => m.key) : [])
  const matches = [...merged.values()]
    .sort((a, b) => Number(exact.has(b.key)) - Number(exact.has(a.key)) || b.rank - a.rank)
    .slice(0, limit)
  return { matches, incomplete: matches.length < limit && byMeaning.full }
}

/** The best chunk of each conversation, best first. */
async function queryVectors(vector: number[], threshold: number, env: Env): Promise<{ matches: Match[]; full: boolean }> {
  const { matches: found } = await env.CONVERSATION_INDEX.query(vector, { topK: MAX_MATCHES })
  const near = found.filter((match) => match.score >= threshold)
  const refs = near.map((match) => ({ ...parseVectorId(match.id), score: match.score }))

  // Deleting a vector takes effect with a delay, so a match can be a chunk that is gone.
  const { results: rows } = await database(env)
    .prepare(
      `SELECT c.conversation_key, c.n, c.first_position, c.preview FROM json_each(?) AS ref
       JOIN conversation_chunks c ON c.conversation_key = ref.value ->> 0 AND c.n = ref.value ->> 1`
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

/** The best message of each conversation, best first. */
async function queryText(query: string, env: Env): Promise<Match[]> {
  const { results } = await database(env)
    .prepare(
      `SELECT key, position, id AS rowid, MIN(rank) AS best FROM (
         SELECT m.conversation_key AS key, m.position, m.rowid AS id, f.rank
         FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?)
       GROUP BY key ORDER BY best LIMIT ?`
    )
    .bind(query, KEYWORD_CONVERSATIONS)
    .all<{ key: string; position: number; rowid: number }>()
  return results.map(({ key, position, rowid }) => ({ key, position, score: null, text: { rowid, query } }))
}

/** Messages with any of the words, without those that share only its common ones. */
async function queryWords(words: string[], env: Env): Promise<Match[]> {
  if (words.length === 0) return []
  const matches = await queryText(words.join(' OR '), env)
  if (words.length === 1 || matches.length === 0) return matches

  const db = database(env)
  const list = JSON.stringify(words)
  const [{ results: counts }, { results: found }] = await Promise.all([
    db
      .prepare(
        `SELECT value AS word, (SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH value) AS count,
           (SELECT COUNT(*) FROM messages) AS total FROM json_each(?)`
      )
      .bind(list)
      .all<{ word: string; count: number; total: number }>(),
    db
      .prepare(
        `SELECT word.value AS word, message.value AS id FROM json_each(?) AS word JOIN json_each(?) AS message
         WHERE EXISTS (SELECT 1 FROM messages_fts WHERE messages_fts MATCH word.value AND rowid = message.value)`
      )
      .bind(list, JSON.stringify(matches.map((m) => m.text!.rowid)))
      .all<{ word: string; id: number }>(),
  ])
  // Inverse document frequency, as in bm25, kept above zero.
  const weights = new Map(counts.map(({ word, count, total }) => [word, Math.log(1 + (total - count + 0.5) / (count + 0.5))]))
  const all = [...weights.values()].reduce((sum, weight) => sum + weight, 0)
  const matched = new Map<number, number>()
  for (const { word, id } of found) matched.set(id, (matched.get(id) ?? 0) + weights.get(word)!)
  return matches.filter((m) => matched.get(m.text!.rowid)! >= all * MIN_WORD_WEIGHT)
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
async function readPassage(hit: ConversationHit, match: Match, words: string[], env: Env): Promise<string | undefined> {
  const conversation = await new ConversationReader(database(env)).get(hit.id)
  const chunks = chunkMessages(conversation?.messages ?? [])
  if (match.chunk) return chunks[match.chunk.n]?.text
  // A long message spans chunks: take the one with most of the words.
  const count = (text: string) => {
    const present = new Set(wordsOf(text))
    return words.filter((word) => present.has(word)).length
  }
  return chunks
    .filter((c) => c.first_position <= match.position && match.position <= c.last_position)
    .map((c) => ({ text: c.text, found: count(c.text) }))
    .reduce<{ text: string; found: number } | undefined>((a, b) => (a && a.found >= b.found ? a : b), undefined)?.text
}

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
/** An FTS5 string: everything in it is text, never an operator. */
const quote = (text: string) => `"${text.replaceAll('"', '""').replaceAll('\0', '')}"`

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
