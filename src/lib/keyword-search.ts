/** Keyword search with the D1 full-text indexes: over messages, and the choice of words for any of them. */

const MAX_CONVERSATIONS = 100
/** Distinct words of a query that count. */
const MAX_WORDS = 64
/**
 * How many occurrences to add up. Beyond this the most common words are ignored,
 * which keeps a long query fast on a large history.
 */
const MAX_OCCURRENCES = 500_000
/**
 * Share of the query that a message must contain, where a rare word weighs more
 * than a common one. Without it, "what do giraffes eat" finds every message with
 * "what" or "do". Chosen by hand, not measured on real history.
 */
const MIN_SHARE = 0.33
/**
 * With only a few memories, every word that is there is in a large part of them, and
 * would weigh next to nothing beside a word that is missing. So weigh as if there were
 * this many. Chosen by hand.
 */
const MIN_MEMORIES = 30

export interface KeywordMatch {
  key: string
  position: number
  rowid: number
  /** The FTS5 query that matched. */
  query: string
}

/** Weight of each word of a query, by folded word. */
export type WordWeights = Map<string, number>

/** A word starts with a letter or digit: emoji can hold combining marks, which the index does not store. */
export const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []
/** Without accents, as the full-text index compares words. */
export const foldedWordsOf = (text: string) => wordsOf(text).map(fold)
const fold = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '')
/** An FTS5 string: everything in it is text, never an operator. */
const quote = (text: string) => `"${text.replaceAll('"', '""').replaceAll('\0', '')}"`

/** The best message of each conversation that has the exact phrase, best first. */
export function searchPhrase(phrase: string, db: D1Database): Promise<KeywordMatch[]> {
  return search(quote(phrase), db)
}

/** The best message of each conversation that has enough of the words, best first. */
export async function searchWords(
  text: string,
  db: D1Database,
  maxOccurrences = MAX_OCCURRENCES
): Promise<{ matches: KeywordMatch[]; weights: WordWeights }> {
  const { query, enough, weights } = await chooseWords(text, db, 'messages', maxOccurrences)
  return { matches: query ? await search(query, db, enough) : [], weights }
}

/** What a match has to have: `query` finds candidates, whose words in `list` have to weigh `min` together. */
export interface ChosenWords {
  /** Null if nothing can match. */
  query: string | null
  enough: { list: Array<Array<string | number>>; min: number }
  weights: WordWeights
}

/** Weighs the words of a query by how rare they are in `table`, which has its index in `<table>_fts`. */
export async function chooseWords(
  text: string,
  db: D1Database,
  table: 'messages' | 'memories',
  maxOccurrences = MAX_OCCURRENCES
): Promise<ChosenWords> {
  const words = [...new Set(wordsOf(text))].slice(0, MAX_WORDS)
  const none = { query: null, enough: { list: [], min: 0 } }
  if (words.length === 0) return { ...none, weights: new Map() }

  const { results } = await db
    .prepare(
      `SELECT value AS word, (SELECT COUNT(*) FROM ${table}_fts WHERE ${table}_fts MATCH '"' || value || '"') AS count,
         (SELECT MAX(rowid) FROM ${table}) AS total FROM json_each(?)`
    )
    .bind(JSON.stringify(words))
    .all<{ word: string; count: number; total: number }>()
  // Inverse document frequency, as in bm25, kept above zero. The highest rowid stands
  // in for the number of rows, because counting reads (and bills) every row.
  const weighted = results.map(({ word, count, total }) => {
    const rows = table === 'memories' ? Math.max(total, MIN_MEMORIES) : total
    return { word, count, weight: Math.log(1 + (rows - count + 0.5) / (count + 0.5)) }
  })
  const weights = new Map(weighted.map(({ word, weight }) => [fold(word), weight]))

  // Rarest first. An ignored word counts neither as found nor as missing.
  let occurrences = 0
  const used = weighted
    .sort((a, b) => a.count - b.count)
    .filter(({ count }, i) => (occurrences += count) <= maxOccurrences || i === 0)
  const min = used.reduce((sum, { weight }) => sum + weight, 0) * MIN_SHARE
  const searched = used.filter(({ count }) => count > 0)

  // The most common words can be left out as long as they cannot reach `min` together.
  const needed = [...searched]
  for (let rest = 0; needed.length > 0; needed.pop()) {
    rest += needed[needed.length - 1].weight
    if (rest >= min) break
  }
  if (needed.length === 0) return { ...none, weights }
  const list = searched.map(({ word, weight }) => [quote(word), weight])
  return { query: needed.map(({ word }) => quote(word)).join(' OR '), enough: { list, min }, weights }
}

/** `enough` keeps messages whose words in `list` weigh at least `min` together. */
async function search(
  query: string,
  db: D1Database,
  enough?: { list: Array<Array<string | number>>; min: number }
): Promise<KeywordMatch[]> {
  // A message without a conversation is of one that was deleted, and goes soon too.
  // The + keeps SQLite from looking up each message in the index one by one.
  const { results } = await db
    .prepare(
      `${enough ? `WITH enough AS MATERIALIZED (
         SELECT f.rowid AS id FROM json_each(?) AS word CROSS JOIN messages_fts f
         WHERE f.messages_fts MATCH word.value ->> 0 GROUP BY f.rowid HAVING SUM(word.value ->> 1) >= ?)` : ''}
       SELECT key, position, id AS rowid, MIN(rank) AS best FROM (
         SELECT m.conversation_key AS key, m.position, m.rowid AS id, f.rank
         FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
         WHERE messages_fts MATCH ? ${enough ? 'AND +f.rowid IN (SELECT id FROM enough)' : ''})
       GROUP BY key HAVING key IN (SELECT key FROM conversations) ORDER BY best LIMIT ?`
    )
    .bind(...(enough ? [JSON.stringify(enough.list), enough.min] : []), query, MAX_CONVERSATIONS)
    .all<{ key: string; position: number; rowid: number }>()
  return results.map(({ key, position, rowid }) => ({ key, position, rowid, query }))
}
