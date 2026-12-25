import { toDate, toId, toRef, type Saved, type Writer } from './memory-store'

/** What an admin does to repair memories: bring back one entry, or undo what some API keys did. */

interface Entry {
  rowid: number
  id: string
  namespace: string
  key: string | null
  text_hash: string
}

export interface Undo {
  /**
   * From `keyId`: a name can be used again by another key. All keys that cannot be trusted
   * at once, because one can have replaced what another wrote.
   */
  keyIds: string[]
  /** Seconds since 1970, both included. */
  since: number
  until: number
  /** The `next_cursor` of the step before: which key, and the last row of it. */
  after: { key: number; rowid: number }
  /** How many entries to look at in this step. */
  limit: number
}

export interface Undone {
  /** Entries that the keys wrote, and that are out of use now. */
  retired: number
  /** Entries that the keys replaced or deleted, and that are back. */
  restored: number
  /** Entries that the keys replaced or deleted, and that another key has saved since. */
  not_restored: string[]
  done: boolean
  next_cursor: string | null
}

const RETIRE = `UPDATE memories SET retired_at = ?1, retired_by = ?2, retired_by_key = ?3`
const RESTORE = 'UPDATE memories SET restored_at = ?1, retired_at = NULL, retired_why = NULL, retired_by = NULL, retired_by_key = NULL, replaced_by = NULL'

/** Brings back a version that was replaced or deleted. The entry in use that has its key, or its text, is retired. */
export async function restoreMemory(db: D1Database, ref: string, writer: Writer): Promise<Omit<Saved, 'status'> & { status: 'restored' | 'unchanged' } | null> {
  const entry = await db.prepare('SELECT rowid, id, namespace, key, text_hash FROM memories WHERE id = ?').bind(toId(ref)).first<Entry>()
  if (!entry) return null
  const same = entry.key === null ? 'key IS NULL AND text_hash = ?5' : 'key = ?5'
  // One transaction. Nothing is retired if the entry was deleted for good since it was read.
  const now = Date.now() / 1000
  const [old, restored, still] = await db.batch<{ id: string; written_by: string; written_at: number }>([
    db
      .prepare(
        `${RETIRE}, retired_why = 'replaced', replaced_by = ?6
         WHERE namespace = ?4 AND ${same} AND retired_at IS NULL AND id <> ?6 AND EXISTS (SELECT 1 FROM memories WHERE id = ?6)
         RETURNING id, written_by, written_at`
      )
      .bind(now, writer.name, writer.id, entry.namespace, entry.key ?? entry.text_hash, entry.id),
    db.prepare(`${RESTORE} WHERE id = ?2 AND retired_at IS NOT NULL RETURNING id`).bind(now, entry.id),
    db.prepare('SELECT id FROM memories WHERE id = ?').bind(entry.id),
  ])
  if (still.results.length === 0) return null
  const before = old.results[0]
  return {
    ref: toRef(entry.id),
    status: restored.results.length > 0 ? 'restored' : 'unchanged',
    replaced: before ? { ref: toRef(before.id), written_by: before.written_by, written_at: toDate(before.written_at) } : null,
  }
}

/** Whether the key has written, replaced or deleted anything that is still stored. */
export async function hasMemories(db: D1Database, keyId: string): Promise<boolean> {
  const found = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM memories WHERE written_by_key = ?1)
         OR EXISTS (SELECT 1 FROM memories WHERE retired_by_key = ?1 AND retired_at IS NOT NULL) AS found`
    )
    .bind(keyId)
    .first<{ found: number }>()
  return found?.found === 1
}

const KEYS = '(SELECT value FROM json_each(?1))'
/** Written by one of the keys in the time that is undone. */
const OWN = `(written_by_key IN ${KEYS} AND written_at BETWEEN ?2 AND ?3)`
/** Replaced or deleted by one of the keys in that time, and not their own work of that time. An admin's undoing is not undone. */
const TAKEN = `(retired_at IS NOT NULL AND retired_by_key IN ${KEYS} AND retired_at BETWEEN ?2 AND ?3
  AND retired_why <> 'undone' AND NOT ${OWN})`

interface Decision {
  /** Version in use that one of the keys wrote. */
  own: string | null
  /** The newest version that they took and did not write. */
  taken: string | null
  taken_rowid: number | null
  /** Another key has saved the entry since. */
  late: number
  /** An admin has brought back a version since: a step before this one, for example. */
  settled: number
  /** Another key's version is in use. */
  in_use: number
}

/** Looks at all versions of each entry. An entry is a `key`, or without one a text. */
function decide(db: D1Database, by: 'key' | 'text', entries: Set<string>, { keyIds, since, until }: Undo): Promise<D1Result<Decision>> {
  const versions = `memories m WHERE m.namespace = e.value ->> 0 AND ${by === 'key' ? 'm.key' : 'm.key IS NULL AND m.text_hash'} = e.value ->> 1`
  // Two lookups, because active and retired rows have separate indexes.
  const other = (condition: string) =>
    `(EXISTS (SELECT 1 FROM ${versions} AND retired_at IS NULL AND ${condition} AND NOT ${OWN})
      OR EXISTS (SELECT 1 FROM ${versions} AND retired_at IS NOT NULL AND retired_why <> 'undone' AND m.rowid <> t.rowid AND ${condition} AND NOT ${OWN}))`
  return db
    .prepare(
      `SELECT (SELECT id FROM ${versions} AND retired_at IS NULL AND ${OWN}) AS own, t.id AS taken, t.rowid AS taken_rowid,
         ${other('written_at >= t.retired_at')} AS late, ${other('restored_at >= t.retired_at')} AS settled,
         EXISTS (SELECT 1 FROM ${versions} AND retired_at IS NULL AND NOT ${OWN}) AS in_use
       FROM json_each(?4) e LEFT JOIN memories t ON t.rowid =
         (SELECT m.rowid FROM ${versions} AND ${TAKEN} ORDER BY retired_at DESC, m.rowid DESC LIMIT 1)`
    )
    .bind(JSON.stringify(keyIds), since, until, `[${[...entries].join()}]`)
    .all<Decision>()
}

/**
 * Undoes one step of what the keys did: what they wrote is retired, and what they replaced
 * or deleted comes back. Of several versions of an entry, only the newest that is not
 * their own does, and none if someone else has saved the entry since.
 * Doing a step again is safe: it goes on with what is left.
 */
export async function undoStep(db: D1Database, undo: Undo, writer: Writer): Promise<Undone> {
  const { keyIds, since, until, after, limit } = undo
  const { results: found } = await db
    .prepare(
      `SELECT rowid, id, namespace, key, text_hash FROM memories
       WHERE written_by_key = ?6 AND ${OWN} AND retired_at IS NULL AND rowid > ?4
       UNION ALL
       SELECT rowid, id, namespace, key, text_hash FROM memories WHERE retired_by_key = ?6 AND ${TAKEN} AND rowid > ?4
       ORDER BY rowid LIMIT ?5`
    )
    .bind(JSON.stringify(keyIds), since, until, after.rowid, limit + 1, keyIds[after.key])
    .all<Entry>()
  const page = found.slice(0, limit)
  const seen = new Set(page.map(({ rowid }) => rowid))
  const retire: string[] = []
  const restore: string[] = []
  const late: string[] = []

  for (const by of ['key', 'text'] as const) {
    const entries = page
      .filter(({ key }) => (key === null) === (by === 'text'))
      .map(({ namespace, key, text_hash }) => JSON.stringify([namespace, key ?? text_hash]))
    if (entries.length === 0) continue
    for (const { own, taken, taken_rowid, ...is } of (await decide(db, by, new Set(entries), undo)).results) {
      if (own) retire.push(own)
      // A text that is in use does not have to come back.
      if (!taken || is.settled || (by === 'text' && is.in_use)) continue
      if (!is.late) restore.push(taken)
      // In the step that found it, so that it is named once.
      else if (seen.has(taken_rowid!)) late.push(taken)
    }
  }

  // One transaction. Someone can have saved an entry since it was read: then it stays as it is.
  const now = Date.now() / 1000
  const [retired, restored] = await db.batch<{ id: string }>([
    db
      .prepare(`${RETIRE}, retired_why = 'undone' WHERE id IN (SELECT value FROM json_each(?4)) AND retired_at IS NULL RETURNING id`)
      .bind(now, writer.name, writer.id, JSON.stringify(retire)),
    db
      .prepare(
        `${RESTORE} WHERE id IN (SELECT value FROM json_each(?2)) AND retired_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM memories a WHERE a.namespace = memories.namespace AND a.key = memories.key AND a.retired_at IS NULL)
           AND NOT EXISTS (SELECT 1 FROM memories a WHERE a.namespace = memories.namespace AND a.key IS NULL AND memories.key IS NULL
                           AND a.text_hash = memories.text_hash AND a.retired_at IS NULL)
         RETURNING id`
      )
      .bind(now, JSON.stringify(restore)),
  ])
  const back = new Set(restored.results.map(({ id }) => id))
  const more = found.length > limit
  const done = !more && after.key + 1 >= keyIds.length
  return {
    retired: retired.results.length,
    restored: back.size,
    not_restored: [...late, ...restore.filter((id) => !back.has(id))].map(toRef),
    done,
    next_cursor: done ? null : more ? `${after.key}_${page[page.length - 1].rowid}` : `${after.key + 1}_0`,
  }
}
