import { toDate, toId, toRef, type Saved, type Writer } from './memory-store'

/** What an admin does to repair memories: bring back one entry, or undo what one API key did. */

interface Entry {
  rowid: number
  id: string
  namespace: string
  key: string | null
  text_hash: string
}

export interface Undo {
  /** From `keyId`: a name can be used again by another key. */
  keyId: string
  /** Seconds since 1970, both included. */
  since: number
  until: number
  /** The `next_cursor` of the step before. */
  after: number
  /** How many entries to look at in this step. */
  limit: number
}

export interface Undone {
  /** Entries that the key wrote, and that are out of use now. */
  retired: number
  /** Entries that the key replaced or deleted, and that are back. */
  restored: number
  /** Entries that the key replaced or deleted, and that another key has saved since. */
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

/** Written by the key in the time that is undone. */
const OWN = '(written_by_key = ?1 AND written_at BETWEEN ?2 AND ?3)'
/** Replaced or deleted by the key in that time, and not its own work of that time. */
const TAKEN = `(retired_at IS NOT NULL AND retired_by_key = ?1 AND retired_at BETWEEN ?2 AND ?3 AND NOT ${OWN})`

/**
 * Undoes one step of what a key did: what it wrote is retired, and what it replaced or
 * deleted comes back. Of several versions with the same key, only the newest that was
 * not its own does, and none if someone else has saved the entry since. What was undone
 * for another key does not count as saved.
 * Doing a step again is safe: it goes on with what is left.
 */
export async function undoStep(db: D1Database, { keyId, since, until, after, limit }: Undo, writer: Writer): Promise<Undone> {
  const { results: found } = await db
    .prepare(
      `SELECT rowid, id, namespace, key, text_hash, 1 AS own FROM memories WHERE ${OWN} AND retired_at IS NULL AND rowid > ?4
       UNION ALL
       SELECT rowid, id, namespace, key, text_hash, 0 AS own FROM memories WHERE ${TAKEN} AND rowid > ?4
       ORDER BY rowid LIMIT ?5`
    )
    .bind(keyId, since, until, after, limit + 1)
    .all<Entry & { own: number }>()
  const page = found.slice(0, limit)
  const retire: string[] = []
  const restore: string[] = []
  const late: string[] = []

  // Without a key, every text is an entry of its own. The same text comes back once.
  const texts = new Map<string, string>()
  for (const entry of page.filter(({ key }) => key === null)) {
    if (entry.own) retire.push(entry.id)
    else texts.set(JSON.stringify([entry.namespace, entry.text_hash]), entry.id)
  }
  restore.push(...texts.values())
  if (texts.size > 0) {
    // The key can have saved the same text itself later. That entry makes room in this step, or nothing would come back.
    const { results } = await db
      .prepare(
        `SELECT m.id FROM json_each(?4) t CROSS JOIN memories m ON m.namespace = t.value ->> 0 AND m.text_hash = t.value ->> 1
         WHERE m.key IS NULL AND m.retired_at IS NULL AND ${OWN}`
      )
      .bind(keyId, since, until, JSON.stringify([...texts.keys()].map((text) => JSON.parse(text))))
      .all<{ id: string }>()
    retire.push(...results.map(({ id }) => id))
  }

  const names = new Set(page.filter(({ key }) => key !== null).map(({ namespace, key }) => JSON.stringify([namespace, key])))
  if (names.size > 0) {
    const { results } = await db
      .prepare(
        `WITH names AS MATERIALIZED (SELECT value ->> 0 AS namespace, value ->> 1 AS key FROM json_each(?4)),
         last AS MATERIALIZED (
           SELECT n.namespace, n.key,
             (SELECT id FROM memories m WHERE m.namespace = n.namespace AND m.key = n.key AND retired_at IS NULL AND ${OWN}) AS own,
             (SELECT rowid FROM memories m WHERE m.namespace = n.namespace AND m.key = n.key AND ${TAKEN}
              ORDER BY retired_at DESC, rowid DESC LIMIT 1) AS taken
           FROM names n)
         SELECT last.own, t.id AS taken, t.rowid AS taken_rowid,
           EXISTS (SELECT 1 FROM memories m WHERE m.namespace = last.namespace AND m.key = last.key AND retired_at IS NULL
                   AND written_at >= t.retired_at AND NOT ${OWN})
           OR EXISTS (SELECT 1 FROM memories m WHERE m.namespace = last.namespace AND m.key = last.key AND retired_at IS NOT NULL
                      AND m.rowid <> t.rowid AND written_at >= t.retired_at AND retired_why <> 'undone' AND NOT ${OWN}) AS late,
           EXISTS (SELECT 1 FROM memories m WHERE m.namespace = last.namespace AND m.key = last.key AND retired_at IS NULL
                   AND restored_at >= t.retired_at AND NOT ${OWN})
           OR EXISTS (SELECT 1 FROM memories m WHERE m.namespace = last.namespace AND m.key = last.key AND retired_at IS NOT NULL
                      AND restored_at >= t.retired_at AND retired_why <> 'undone' AND NOT ${OWN}) AS settled
         FROM last LEFT JOIN memories t ON t.rowid = last.taken`
      )
      .bind(keyId, since, until, JSON.stringify([...names].map((name) => JSON.parse(name))))
      .all<{ own: string | null; taken: string | null; taken_rowid: number | null; late: number; settled: number }>()
    const seen = new Set(page.map(({ rowid }) => rowid))
    for (const { own, taken, taken_rowid, late: savedSince, settled } of results) {
      if (own) retire.push(own)
      // An admin has brought back a version since: a step before this one, for example.
      if (settled) continue
      if (taken && !savedSince) restore.push(taken)
      // In the step that found it, so that it is named once.
      else if (taken && seen.has(taken_rowid!)) late.push(taken)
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
  const withoutKey = new Set(texts.values())
  const back = new Set(restored.results.map(({ id }) => id))
  const done = found.length <= limit
  return {
    retired: retired.results.length,
    restored: back.size,
    // A text without a key that did not come back is in use already.
    not_restored: [...late, ...restore.filter((id) => !back.has(id) && !withoutKey.has(id))].map(toRef),
    done,
    next_cursor: done ? null : String(page[page.length - 1].rowid),
  }
}
