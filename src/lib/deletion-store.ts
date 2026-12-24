import type { ChunkRef } from './conversation-store'
import { OLD_RECORD_PREFIX } from './types'

export type DeletionPhase = 'files' | 'uploads' | 'records' | 'markers' | 'finished'

export interface DeletionJob {
  target: string
  requested_at: number
  phase: DeletionPhase
  cursor: string | null
}

export interface NotebookUse {
  id: string
  workspace_id: string
  title: string
}

export const EVERYTHING = 'everything'
/** Files and conversations from before this time are gone, or used by a notebook only. */
export const RESET_AT = `COALESCE((SELECT requested_at FROM deletion_jobs WHERE target = '${EVERYTHING}'), -1)`

const KEYS = 'IN (SELECT value FROM json_each(?1))'
const NOT_STORED = 'NOT IN (SELECT key FROM conversations)'
const USED_FILES = `SELECT s.r2_object_key FROM sources s JOIN notebooks n ON n.id = s.notebook_id
  WHERE s.deleted_at IS NULL AND n.deleted_at IS NULL`
const STALE_PER_PAGE = 1000

/** What was deleted and what is left to do, in D1. */
export class DeletionStore {
  constructor(private readonly db: D1Database) {}

  /** Hide a conversation at once, and keep it from being imported again. */
  removeConversation(key: string, id: string, mayHaveRecord: boolean): Promise<unknown> {
    return this.db.batch([
      this.db.prepare('INSERT OR IGNORE INTO deleted_conversations VALUES (?)').bind(key),
      this.db.prepare('INSERT OR IGNORE INTO conversations_to_sweep VALUES (?)').bind(key),
      this.db.prepare('DELETE FROM conversations WHERE key = ?').bind(key),
      this.db.prepare('DELETE FROM reindex_files WHERE r2_key = ?').bind(OLD_RECORD_PREFIX + id),
      ...(mayHaveRecord ? [this.db.prepare('INSERT OR IGNORE INTO old_records_to_delete VALUES (?)').bind(id)] : []),
    ])
  }

  /** Begin deleting an upload, or begin again. Returns how many conversations that hides. */
  async removeUpload(uploadId: string): Promise<number> {
    const [, count] = await this.db.batch<{ n: number }>([
      this.startJob(uploadId),
      ...[
        'SELECT COUNT(*) AS n FROM conversations WHERE upload_id = ?',
        'INSERT OR IGNORE INTO deleted_with_upload SELECT key FROM conversations WHERE upload_id = ?',
        'INSERT OR IGNORE INTO conversations_to_sweep SELECT key FROM conversations WHERE upload_id = ?',
        'DELETE FROM conversations WHERE upload_id = ?',
        'DELETE FROM reindex_files WHERE upload_id = ?',
        'DELETE FROM imported_uploads WHERE upload_id = ?',
      ].map((sql) => this.db.prepare(sql).bind(uploadId)),
    ])
    return count.results[0].n
  }

  /** Begin deleting everything, or begin again. Returns how many conversations that hides. */
  async removeEverything(): Promise<number> {
    const [count] = await this.db.batch<{ n: number }>([
      this.db.prepare('SELECT COUNT(*) AS n FROM conversations'),
      this.startJob(EVERYTHING),
      this.db.prepare('INSERT OR IGNORE INTO conversations_to_sweep SELECT key FROM conversations'),
      ...['conversations', 'deleted_conversations', 'deleted_with_upload', 'reindex', 'reindex_files', 'imported_uploads'].map((table) =>
        this.db.prepare(`DELETE FROM ${table}`)
      ),
    ])
    return count.results[0].n
  }

  /**
   * Take conversations that were deleted by themselves off the list, or all with null, so
   * that they can be imported again. Only from a file: their record from before v0.5 is
   * still kept out. Returns how many.
   */
  async forget(key: string | null): Promise<number> {
    const [before] = await this.db.batch<{ n: number }>([
      this.db.prepare('SELECT COUNT(*) AS n FROM deleted_conversations WHERE ?1 IS NULL OR key = ?1').bind(key),
      this.db.prepare('INSERT OR IGNORE INTO deleted_with_upload SELECT key FROM deleted_conversations WHERE ?1 IS NULL OR key = ?1').bind(key),
      this.db.prepare('DELETE FROM deleted_conversations WHERE ?1 IS NULL OR key = ?1').bind(key),
    ])
    return before.results[0].n
  }

  /** Whether this upload was deleted, and when everything was, or null. */
  async removed(uploadId: string): Promise<{ upload: boolean; everything: number | null }> {
    const row = await this.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM deletion_jobs WHERE target = ?1) AS upload,
                (SELECT requested_at FROM deletion_jobs WHERE target = '${EVERYTHING}') AS everything`
      )
      .bind(uploadId)
      .first<{ upload: number; everything: number | null }>()
    return { upload: row!.upload === 1, everything: row!.everything }
  }

  async hasConversations(uploadId: string): Promise<boolean> {
    return (await this.db.prepare('SELECT 1 FROM conversations WHERE upload_id = ? LIMIT 1').bind(uploadId).first()) !== null
  }

  /** Everything first, because it includes the others. */
  nextJob(): Promise<DeletionJob | null> {
    return this.db
      .prepare(
        `SELECT target, requested_at, phase, cursor FROM deletion_jobs WHERE phase <> 'finished'
         ORDER BY target <> '${EVERYTHING}', requested_at LIMIT 1`
      )
      .first<DeletionJob>()
  }

  /** Does nothing if the job was started again since. */
  move({ target, requested_at }: DeletionJob, phase: DeletionPhase, cursor: string | null): Promise<unknown> {
    return this.db
      .prepare('UPDATE deletion_jobs SET phase = ?, cursor = ? WHERE target = ? AND requested_at = ?')
      .bind(phase, cursor, target, requested_at)
      .run()
  }

  async keysToSweep(limit: number): Promise<string[]> {
    const { results } = await this.db.prepare('SELECT key FROM conversations_to_sweep LIMIT ?').bind(limit).all<{ key: string }>()
    return results.map((row) => row.key)
  }

  /** Delete chunks and some of the messages. Returns vectors to delete. */
  async sweep(keys: string[], messages: number): Promise<ChunkRef[]> {
    const json = JSON.stringify(keys)
    const gone = `conversation_key ${KEYS} AND conversation_key ${NOT_STORED}`
    const results = await this.db.batch<ChunkRef>([
      this.db.prepare(`INSERT OR IGNORE INTO stale_vectors SELECT conversation_key, n FROM conversation_chunks WHERE ${gone}`).bind(json),
      this.db.prepare(`DELETE FROM conversation_chunks WHERE ${gone}`).bind(json),
      this.db.prepare(`DELETE FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE ${gone} LIMIT ?2)`).bind(json, messages),
      this.db.prepare(`SELECT conversation_key, n FROM stale_vectors WHERE ${gone} LIMIT ${STALE_PER_PAGE}`).bind(json),
    ])
    return results[3].results
  }

  /** Call once Vectorize has been told to delete these. A conversation with more left stays on the list. */
  swept(keys: string[], vectors: ChunkRef[]): Promise<unknown> {
    return this.db.batch([
      this.db
        .prepare(
          `DELETE FROM stale_vectors WHERE (conversation_key, n) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))
           AND conversation_key ${NOT_STORED}`
        )
        .bind(JSON.stringify(vectors.map((ref) => [ref.conversation_key, ref.n]))),
      this.db
        .prepare(
          `DELETE FROM conversations_to_sweep WHERE key ${KEYS} AND (key IN (SELECT key FROM conversations) OR NOT (
             EXISTS (SELECT 1 FROM messages WHERE conversation_key = key) OR EXISTS (SELECT 1 FROM stale_vectors WHERE conversation_key = key)))`
        )
        .bind(JSON.stringify(keys)),
    ])
  }

  async oldRecordsToDelete(limit: number): Promise<string[]> {
    const { results } = await this.db.prepare('SELECT id FROM old_records_to_delete LIMIT ?').bind(limit).all<{ id: string }>()
    return results.map((row) => row.id)
  }

  oldRecordsDeleted(ids: string[]): Promise<unknown> {
    return this.db.prepare(`DELETE FROM old_records_to_delete WHERE id ${KEYS}`).bind(JSON.stringify(ids)).run()
  }

  /** Which of these records from before v0.5 were deleted: with their upload, or with their conversation. */
  async deletedRecords(records: Array<{ key: string; upload_id: string }>): Promise<Set<string>> {
    const { results } = await this.db
      .prepare(
        `SELECT value ->> 0 AS key FROM json_each(?) WHERE value ->> 1 IN (SELECT target FROM deletion_jobs)
         OR value ->> 0 IN (SELECT key FROM deleted_conversations UNION ALL SELECT key FROM deleted_with_upload)`
      )
      .bind(JSON.stringify(records.map((record) => [record.key, record.upload_id])))
      .all<{ key: string }>()
    return new Set(results.map((row) => row.key))
  }

  /** Notebooks that use a file of this upload. */
  async notebooksUsing(uploadId: string): Promise<NotebookUse[]> {
    const { results } = await this.db
      .prepare(
        `SELECT DISTINCT n.id, n.workspace_id, n.title FROM sources s JOIN notebooks n ON n.id = s.notebook_id
         WHERE s.deleted_at IS NULL AND n.deleted_at IS NULL AND substr(s.r2_object_key, 1, length(?1)) = ?1`
      )
      .bind(`uploads/${uploadId}/`)
      .all<NotebookUse>()
    return results
  }

  /** Which of these files a notebook uses, leaving out uploads that were deleted on their own. */
  async usedFiles(keys: string[]): Promise<Set<string>> {
    const { results } = await this.db
      .prepare(
        `SELECT value AS key FROM json_each(?) WHERE value IN (${USED_FILES})
         AND NOT EXISTS (SELECT 1 FROM deletion_jobs WHERE substr(value, 1, length(target) + 9) = 'uploads/' || target || '/')`
      )
      .bind(JSON.stringify(keys))
      .all<{ key: string }>()
    return new Set(results.map((row) => row.key))
  }

  async kept(): Promise<{ notebooks: number; files: number }> {
    const row = await this.db
      .prepare(`SELECT (SELECT COUNT(*) FROM notebooks WHERE deleted_at IS NULL) AS notebooks, (SELECT COUNT(DISTINCT r2_object_key) FROM (${USED_FILES})) AS files`)
      .first<{ notebooks: number; files: number }>()
    return row!
  }

  /** Count a try before the work: a run that is killed cannot do it afterwards. */
  async countStart(): Promise<number> {
    const row = await this.db.prepare('UPDATE deletion_state SET starts = starts + 1 RETURNING starts').first<{ starts: number }>()
    return row!.starts
  }

  /** Until some work is done, no retry older than this one counts. */
  expectRetry(retry: string): Promise<unknown> {
    return this.db.prepare(`UPDATE deletion_state SET retry = MAX(COALESCE(retry, ''), ?)`).bind(retry).run()
  }

  async isExpected(retry: string): Promise<boolean> {
    return (await this.db.prepare(`SELECT 1 FROM deletion_state WHERE COALESCE(retry, '') <= ?`).bind(retry).first()) !== null
  }

  /**
   * The last piece of work was done, or failed with this problem. When it was done, every
   * retry counts again. Otherwise the number of one that is gone could keep out the next.
   */
  note(problem: string | null): Promise<unknown> {
    return this.db
      .prepare('UPDATE deletion_state SET starts = CASE WHEN ?1 IS NULL THEN 0 ELSE starts END, retry = CASE WHEN ?1 IS NULL THEN NULL ELSE retry END, problem = ?1, updated_at = ?2')
      .bind(problem, new Date().toISOString())
      .run()
  }

  async status() {
    const row = await this.db
      .prepare(
        `SELECT problem, updated_at, (
           SELECT COUNT(*) FROM conversations_to_sweep) AS conversations_left, (SELECT COUNT(*) FROM old_records_to_delete) AS old_records_left,
           (SELECT COUNT(*) FROM deleted_conversations) AS deleted_conversations
         FROM deletion_state`
      )
      .first<{ problem: string | null; updated_at: string | null; conversations_left: number; old_records_left: number; deleted_conversations: number }>()
    const { results: jobs } = await this.db
      .prepare(`SELECT target, phase FROM deletion_jobs WHERE phase <> 'finished' ORDER BY requested_at LIMIT 50`)
      .all<{ target: string; phase: DeletionPhase }>()
    return { finished: jobs.length === 0 && row!.conversations_left + row!.old_records_left === 0, ...row!, jobs }
  }

  private startJob(target: string): D1PreparedStatement {
    return this.db
      .prepare(`INSERT OR REPLACE INTO deletion_jobs (target, requested_at, phase) VALUES (?, ?, 'files')`)
      .bind(target, Date.now() / 1000)
  }
}
