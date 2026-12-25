import { sha256Hex } from './hash'
import { RESERVED_NAMESPACE, type MemoryInput, type MemoryKind } from './memory-input'
import { inScope, memoryWords, type MemoryWords } from './memory-words'

/** Longer texts are cut in lists. */
const PREVIEW = 1_000
const REF_PREFIX = 'memory:'

export const toRef = (id: string) => REF_PREFIX + id
const toId = (ref: string) => (ref.startsWith(REF_PREFIX) ? ref.slice(REF_PREFIX.length) : ref)
const toDate = (seconds: number) => new Date(seconds * 1000).toISOString()

type Via = 'mcp' | 'api' | 'cron'
/** The API key that makes a change. `id` is from `keyId`. */
export interface Writer {
  name: string
  id: string
}

interface Row {
  rowid: number
  id: string
  namespace: string
  key: string | null
  kind: MemoryKind
  title: string
  text: string
  more: number
  origin: string | null
  written_by: string
  via: Via
  written_at: number
  retired_at: number | null
  retired_why: 'replaced' | 'deleted' | null
  retired_by: string | null
  replaced_by: string | null
}

export interface Memory {
  ref: string
  namespace: string
  key: string | null
  kind: MemoryKind
  title: string
  text: string
  /** `text` is only the start. */
  more: boolean
  origin: string | null
  written_by: string
  via: Via
  written_at: string
  retired: { at: string; why: 'replaced' | 'deleted'; by: string; replaced_by: string | null } | null
}

export interface Saved {
  ref: string
  status: 'created' | 'replaced' | 'unchanged'
  /** The version that this one took the place of. */
  replaced: { ref: string; written_by: string; written_at: string } | null
}

export interface MemoryFilter {
  namespace?: string
  written_by?: string
  /** Seconds since 1970. */
  since?: number
  /** Only what was replaced or deleted, instead of what is active. */
  retired: boolean
  limit: number
  /** The last entry of the page before. */
  before?: { written_at: number; rowid: number }
}

const COLUMNS = 'rowid, id, namespace, key, kind, title, origin, written_by, via, written_at, retired_at, retired_why, retired_by, replaced_by'

function toMemory(row: Row): Memory {
  const { namespace, key, kind, title, text, origin, written_by, via } = row
  const retired =
    row.retired_at !== null && row.retired_why && row.retired_by
      ? { at: toDate(row.retired_at), why: row.retired_why, by: row.retired_by, replaced_by: row.replaced_by && toRef(row.replaced_by) }
      : null
  return { ref: toRef(row.id), namespace, key, kind, title, text, more: row.more === 1, origin, written_by, via, written_at: toDate(row.written_at), retired }
}

/** A weak match has only a small part of the query. */
export interface MemoryMatches extends Pick<MemoryWords, 'missing' | 'cut'> {
  results: Array<Memory & { weak: boolean }>
}

/** At most PREVIEW characters of a snippet that has a \x01 before each word that matched. A "word" can be very long. */
function aroundMatch(snippet: string): string {
  const at = snippet.indexOf('\x01')
  const text = snippet.replaceAll('\x01', '')
  return text.length <= PREVIEW ? text : text.slice(Math.max(0, at - PREVIEW / 2)).slice(0, PREVIEW)
}

export class MemoryStore {
  constructor(private db: D1Database) {}

  /**
   * With a `key`, replaces the entry that has it. Without one, the same text is the
   * same entry. Saving what is already there writes nothing.
   */
  async save(input: MemoryInput, writer: Writer, via: Via): Promise<Saved> {
    const { namespace, key, kind, title, text, origin } = input
    const id = crypto.randomUUID().replaceAll('-', '')
    const hash = await sha256Hex(JSON.stringify([kind, title, text]))
    const now = Date.now() / 1000

    // One transaction, and unique indexes: two writers at once leave one active entry.
    const [old, , active] = await this.db.batch<Pick<Row, 'id' | 'written_by' | 'written_at'>>([
      this.db
        .prepare(
          `UPDATE memories SET retired_at = ?, retired_why = 'replaced', retired_by = ?, retired_by_key = ?, replaced_by = ?
           WHERE namespace = ? AND key = ? AND retired_at IS NULL AND text_hash <> ? RETURNING id, written_by, written_at`
        )
        .bind(now, writer.name, writer.id, id, namespace, key, hash),
      this.db
        .prepare(
          `INSERT INTO memories (id, namespace, key, kind, title, text, text_hash, origin, written_by, written_by_key, via, written_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
        )
        .bind(id, namespace, key, kind, title, text, hash, origin, writer.name, writer.id, via, now),
      key === null
        ? this.db.prepare('SELECT id FROM memories WHERE namespace = ? AND key IS NULL AND text_hash = ? AND retired_at IS NULL').bind(namespace, hash)
        : this.db.prepare('SELECT id FROM memories WHERE namespace = ? AND key = ? AND retired_at IS NULL').bind(namespace, key),
    ])

    const found = active.results[0]
    if (!found) throw new Error('The memory was not saved')
    const before = old.results[0]
    return {
      ref: toRef(found.id),
      status: found.id !== id ? 'unchanged' : before ? 'replaced' : 'created',
      replaced: before ? { ref: toRef(before.id), written_by: before.written_by, written_at: toDate(before.written_at) } : null,
    }
  }

  /** Also one that is retired. */
  async get(ref: string): Promise<Memory | null> {
    const row = await this.db.prepare(`SELECT ${COLUMNS}, text, 0 AS more FROM memories WHERE id = ?`).bind(toId(ref)).first<Row>()
    return row && toMemory(row)
  }

  /**
   * Active entries that have a word of the query. Strong matches come first, then weak ones,
   * each with the best first. A long text is cut to the part that matched.
   */
  async search(text: string, limit: number, namespace?: string): Promise<MemoryMatches> {
    const scope = { sql: inScope(namespace), value: namespace ?? RESERVED_NAMESPACE }
    const { list, strong, missing, cut } = await memoryWords(text, this.db, scope)
    if (list.length === 0) return { results: [], missing, cut }
    // The texts are cut last, and only for the entries that are returned: that reads each of them whole.
    const { results } = await this.db
      .prepare(
        `WITH found AS MATERIALIZED (
           SELECT f.rowid AS id, SUM(word.value ->> 1) AS weight FROM json_each(?2) AS word CROSS JOIN memories_fts f
           WHERE f.memories_fts MATCH word.value ->> 0 GROUP BY f.rowid),
         best AS MATERIALIZED (
           SELECT m.rowid AS id, found.weight < ?3 AS weak, f.rank AS score
           FROM memories_fts f CROSS JOIN found ON found.id = f.rowid CROSS JOIN memories m ON m.rowid = f.rowid
           WHERE f.memories_fts MATCH ?4 AND ${scope.sql}
           ORDER BY weak, score, m.kind = 'fact' DESC, m.rowid DESC LIMIT ?5)
         SELECT ${COLUMNS.split(', ').map((column) => `m.${column}`).join(', ')}, best.weak, length(m.text) > ${PREVIEW} AS more,
           CASE WHEN length(m.text) > ${PREVIEW} THEN snippet(memories_fts, 1, char(1), '', '…', 64) ELSE m.text END AS text
         FROM best CROSS JOIN memories_fts ON memories_fts.rowid = best.id CROSS JOIN memories m ON m.rowid = best.id
         WHERE memories_fts MATCH ?4
         ORDER BY best.weak, best.score, m.kind = 'fact' DESC, m.rowid DESC`
      )
      .bind(scope.value, JSON.stringify(list), strong, list.map(([word]) => word).join(' OR '), limit)
      .all<Row & { weak: number }>()
    return {
      results: results.map((row) => ({ ...toMemory(row.more === 1 ? { ...row, text: aroundMatch(row.text) } : row), weak: row.weak === 1 })),
      missing,
      cut,
    }
  }

  /** Newest first. */
  async list(filter: MemoryFilter): Promise<{ results: Memory[]; next_cursor: string | null }> {
    const conditions = [`retired_at IS ${filter.retired ? 'NOT NULL' : 'NULL'}`]
    const params: Array<string | number> = []
    const where = (condition: string, value?: string | number) => {
      if (value === undefined) return
      conditions.push(condition)
      params.push(value)
    }
    where(`namespace ${filter.namespace === undefined ? '<>' : '='} ?`, filter.namespace ?? RESERVED_NAMESPACE)
    where('written_by = ?', filter.written_by)
    where('written_at >= ?', filter.since)
    if (filter.before) {
      conditions.push('(written_at, rowid) < (?, ?)')
      params.push(filter.before.written_at, filter.before.rowid)
    }
    const { results } = await this.db
      .prepare(
        `SELECT ${COLUMNS}, substr(text, 1, ${PREVIEW}) AS text, length(text) > ${PREVIEW} AS more
         FROM memories WHERE ${conditions.join(' AND ')} ORDER BY written_at DESC, rowid DESC LIMIT ?`
      )
      .bind(...params, filter.limit + 1)
      .all<Row>()
    const page = results.slice(0, filter.limit)
    const last = page[page.length - 1]
    return { results: page.map(toMemory), next_cursor: results.length > page.length ? `${last.written_at}_${last.rowid}` : null }
  }

  /**
   * Deletes one version for good. Returns the other versions with the same key, which
   * can hold the same text, or null if there is no such memory.
   */
  async deleteForGood(ref: string): Promise<{ other_versions: string[] } | null> {
    const id = toId(ref)
    // One transaction: if this fails, the names of the other versions are not lost.
    const [others, deleted] = await this.db.batch<Pick<Row, 'id'>>([
      this.db
        .prepare(
          `WITH this AS (SELECT namespace, key FROM memories WHERE id = ?1 AND key IS NOT NULL)
           SELECT id, rowid FROM memories WHERE (namespace, key) = (SELECT namespace, key FROM this) AND retired_at IS NULL AND id <> ?1
           UNION ALL
           SELECT id, rowid FROM memories WHERE (namespace, key) = (SELECT namespace, key FROM this) AND retired_at IS NOT NULL AND id <> ?1
           ORDER BY 2 DESC LIMIT 100`
        )
        .bind(id),
      this.db.prepare('DELETE FROM memories WHERE id = ? RETURNING id').bind(id),
    ])
    return deleted.results.length > 0 ? { other_versions: others.results.map((row) => toRef(row.id)) } : null
  }
}
