import { MAX_WORDS, quote, wordsOf } from './keyword-search'

/** A match on less than this share of the query is weak. A rare word weighs more than a common one. Chosen by hand, not measured. */
const STRONG_SHARE = 0.25
/** Weigh as if there were at least this many memories: among four, every word looks common. Chosen by hand. */
const MIN_MEMORIES = 30
/** Beyond this many, the highest rowid stands in for the number of memories, because counting reads (and bills) every row. */
const MAX_COUNTED = 1_000

/** SQL for the memories that are searched. `?1` is the namespace. Without one, it is the namespace to leave out. */
export const inScope = (namespace?: string) => `m.retired_at IS NULL AND m.namespace ${namespace === undefined ? '<>' : '='} ?1`

export interface MemoryWords {
  /** Each word that a memory has, as an FTS5 string, and its weight. */
  list: Array<[string, number]>
  /** What the words of a strong match weigh together, at least. */
  strong: number
  /** Words that no memory has. */
  missing: string[]
  /** The query has more different words than are searched. */
  cut: boolean
}

/** Weighs the words of a query by how rare they are among the memories in `scope`. */
export async function memoryWords(text: string, db: D1Database, scope: { sql: string; value: string }): Promise<MemoryWords> {
  const all = [...new Set(wordsOf(text))]
  const words = all.slice(0, MAX_WORDS)
  if (words.length === 0) return { list: [], strong: 0, missing: [], cut: false }
  const { results } = await db
    .prepare(
      `SELECT value AS word,
         (SELECT COUNT(*) FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
          WHERE memories_fts MATCH '"' || value || '"' AND ${scope.sql}) AS count,
         (SELECT COUNT(*) FROM (SELECT 1 FROM memories m WHERE ${scope.sql} LIMIT ${MAX_COUNTED})) AS counted,
         (SELECT MAX(rowid) FROM memories) AS highest
       FROM json_each(?2)`
    )
    .bind(scope.value, JSON.stringify(words))
    .all<{ word: string; count: number; counted: number; highest: number }>()
  // Inverse document frequency, as in bm25, kept above zero.
  const weighted = results.map(({ word, count, counted, highest }) => {
    const total = Math.max(counted < MAX_COUNTED ? counted : highest, MIN_MEMORIES)
    return { word, count, weight: Math.log(1 + (total - count + 0.5) / (count + 0.5)) }
  })
  return {
    list: weighted.filter(({ count }) => count > 0).map(({ word, weight }) => [quote(word), weight]),
    strong: weighted.reduce((sum, { weight }) => sum + weight, 0) * STRONG_SHARE,
    missing: weighted.filter(({ count }) => count === 0).map(({ word }) => word),
    cut: all.length > words.length,
  }
}
