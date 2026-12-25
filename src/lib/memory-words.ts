import { MAX_WORDS, quote, wordsOf } from './keyword-search'

/**
 * A word is too common to find memories by itself if it weighs less than this share of
 * the rarest word of the query. Without it, "what do giraffes eat" finds every memory
 * with "what". Chosen by hand, not measured.
 */
const MIN_WEIGHT = 0.2
/** Weigh as if there were at least this many memories: among four, every word looks common. Chosen by hand. */
const MIN_MEMORIES = 30

/**
 * The words that find a memory, each by itself. Words that no memory has do not count
 * against the others: that would hide what is there, and more so the more there is.
 */
export async function memoryWords(text: string, db: D1Database): Promise<{ query: string | null; tooCommon: string[] }> {
  const words = [...new Set(wordsOf(text))].slice(0, MAX_WORDS)
  if (words.length === 0) return { query: null, tooCommon: [] }
  const { results } = await db
    .prepare(
      `SELECT value AS word, (SELECT COUNT(*) FROM memories_fts WHERE memories_fts MATCH '"' || value || '"') AS count,
         (SELECT MAX(rowid) FROM memories) AS total FROM json_each(?)`
    )
    .bind(JSON.stringify(words))
    .all<{ word: string; count: number; total: number }>()
  // Inverse document frequency, as in bm25, kept above zero.
  const weighted = results.map(({ word, count, total }) => ({
    word,
    count,
    weight: Math.log(1 + (Math.max(total, MIN_MEMORIES) - count + 0.5) / (count + 0.5)),
  }))
  const min = Math.max(...weighted.map(({ weight }) => weight)) * MIN_WEIGHT
  const present = weighted.filter(({ count }) => count > 0)
  const used = present.filter(({ weight }) => weight >= min)
  return {
    query: used.map(({ word }) => quote(word)).join(' OR ') || null,
    tooCommon: present.filter((word) => !used.includes(word)).map(({ word }) => word),
  }
}
