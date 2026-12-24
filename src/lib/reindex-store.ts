import { RESET_AT } from './deletion-store'
import type { ImportCheckpoint } from './types'

export type ReindexPhase = 'listing' | 'files' | 'records' | 'finished'
export type FileOutcome = 'imported' | 'partial' | 'no_conversations' | 'failed'

export interface ReindexState {
  run: string
  step: number
  phase: ReindexPhase
  cursor: string | null
  starts: number
  /** Everything was deleted once, so no old record may be imported. */
  reset: number
}

export interface ReindexFile {
  r2_key: string
  upload_id: string
  checkpoint: ImportCheckpoint | null
  starts: number
  error: string | null
}

export interface ReindexStatus {
  phase: ReindexPhase | 'not_started'
  problem: string | null
  files: Record<FileOutcome | 'pending', number>
  started_at: string | null
  updated_at: string | null
}

const MAX_FAILURES_SHOWN = 50
/** Longer than any wait between two steps, which is at most an hour, and a run. */
const STALLED_AFTER_MS = 2 * 3600 * 1000
const now = () => new Date().toISOString()

/** Where a reindex is, in D1. */
export class ReindexStore {
  constructor(private readonly db: D1Database) {}

  state(): Promise<ReindexState | null> {
    return this.db.prepare(`SELECT run, step, phase, cursor, starts, ${RESET_AT} > 0 AS reset FROM reindex`).first<ReindexState>()
  }

  /** Begin, or continue one that has not finished. Returns the new run's name. */
  async start(): Promise<string> {
    const run = crypto.randomUUID()
    const state = await this.state()
    if (state && state.phase !== 'finished') {
      await this.db.batch([
        // Pages are read again from the first one, because an old cursor may no longer work.
        this.db
          .prepare('UPDATE reindex SET run = ?, step = 0, cursor = NULL, starts = 0, problem = NULL, last_error = NULL, updated_at = ?')
          .bind(run, now()),
        // Give old records that failed another chance too.
        this.db.prepare('DELETE FROM reindex_files WHERE uploaded_at = 0'),
      ])
      return run
    }
    await this.db.batch([
      this.db.prepare('DELETE FROM reindex_files'),
      this.db
        .prepare(
          `INSERT OR REPLACE INTO reindex (id, run, step, phase, cursor, problem, started_at, updated_at)
           VALUES (1, ?1, 0, 'listing', NULL, NULL, ?2, ?2)`
        )
        .bind(run, now()),
    ])
    return run
  }

  /** Does nothing if another run has started since. */
  async move({ run, phase, cursor }: Pick<ReindexState, 'run' | 'phase' | 'cursor'>): Promise<void> {
    await this.db
      .prepare('UPDATE reindex SET phase = ?, cursor = ?, starts = 0, problem = NULL, last_error = NULL, updated_at = ? WHERE run = ?')
      .bind(phase, cursor, now(), run)
      .run()
  }

  async endStep(run: string, step: number, problem: string | null, lastError: string | null): Promise<void> {
    await this.db
      .prepare('UPDATE reindex SET step = ?, problem = ?, last_error = ?, updated_at = ? WHERE run = ?')
      .bind(step + 1, problem, lastError, now(), run)
      .run()
  }

  /** Count a start of the page of old records before the work, or forget the count. */
  countPageStart(run: string, starts: number): Promise<unknown> {
    return this.db.prepare('UPDATE reindex SET starts = ? WHERE run = ?').bind(starts, run).run()
  }

  /**
   * Write down that a record failed, before trying it: a run that is killed cannot
   * do it afterwards. Returns how often it has been tried, this time included.
   */
  async failRecord(key: string, uploadId: string, error: string): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO reindex_files (r2_key, upload_id, uploaded_at, status, error, starts) VALUES (?, ?, 0, 'failed', ?, 1)
         ON CONFLICT (r2_key) DO UPDATE SET starts = starts + 1 RETURNING starts`
      )
      .bind(key, uploadId, error)
      .first<{ starts: number }>()
    return row!.starts
  }

  forgetRecords(keys: string[]): Promise<unknown> {
    return this.db.prepare('DELETE FROM reindex_files WHERE r2_key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(keys)).run()
  }

  /** How often each of these records was tried, if it is listed as failed. */
  async recordTries(keys: string[]): Promise<Map<string, number>> {
    const { results } = await this.db
      .prepare('SELECT r2_key, starts FROM reindex_files WHERE r2_key IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(keys))
      .all<{ r2_key: string; starts: number }>()
    return new Map(results.map((row) => [row.r2_key, row.starts]))
  }

  async wasReset(): Promise<boolean> {
    return (await this.db.prepare(`SELECT ${RESET_AT} > 0 AS reset`).first<{ reset: number }>())!.reset === 1
  }

  /** Leaves out files that "delete everything" kept for a notebook. */
  async addFiles(files: Array<{ r2_key: string; upload_id: string; uploaded_at: number }>): Promise<void> {
    if (files.length === 0) return
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO reindex_files (r2_key, upload_id, uploaded_at)
         SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)
         WHERE value ->> 2 > ${RESET_AT} AND value ->> 1 NOT IN (SELECT target FROM deletion_jobs)`
      )
      .bind(JSON.stringify(files.map((f) => [f.r2_key, f.upload_id, f.uploaded_at])))
      .run()
  }

  async nextFile(): Promise<ReindexFile | null> {
    const row = await this.db
      .prepare(
        `SELECT r2_key, upload_id, checkpoint, starts, error FROM reindex_files
         WHERE status = 'pending' ORDER BY uploaded_at, r2_key LIMIT 1`
      )
      .first<Omit<ReindexFile, 'checkpoint'> & { checkpoint: string | null }>()
    return row && { ...row, checkpoint: row.checkpoint === null ? null : JSON.parse(row.checkpoint) }
  }

  countStart(key: string): Promise<unknown> {
    return this.file(key, 'starts = starts + 1')
  }

  /** The error was not about this file, so the attempt does not count. */
  forgetStarts(key: string): Promise<unknown> {
    return this.file(key, 'starts = 0')
  }

  noteError(key: string, error: string): Promise<unknown> {
    return this.file(key, 'error = ?', error)
  }

  saveCheckpoint(key: string, checkpoint: ImportCheckpoint): Promise<unknown> {
    return this.file(key, 'checkpoint = ?, indexed = ?, starts = 0, error = NULL', JSON.stringify(checkpoint), checkpoint.indexed)
  }

  finishFile(key: string, status: FileOutcome, { indexed = 0, error = null }: { indexed?: number; error?: string | null } = {}): Promise<unknown> {
    return this.db.batch([
      this.db
        .prepare('UPDATE reindex_files SET status = ?, indexed = max(indexed, ?), error = ?, checkpoint = NULL WHERE r2_key = ?')
        .bind(status, indexed, error, key),
      this.db
        .prepare(`INSERT OR IGNORE INTO imported_uploads SELECT upload_id FROM reindex_files WHERE r2_key = ? AND status = 'imported'`)
        .bind(key),
    ])
  }

  /** Whether a notebook uses this file, as something other than a chat export. */
  async isNotebookText(key: string): Promise<boolean> {
    return (await this.db.prepare(`SELECT 1 FROM sources WHERE r2_object_key = ? AND type <> 'chat_export' LIMIT 1`).bind(key).first()) !== null
  }

  /** Which of these uploads were imported completely, now or by an earlier reindex. */
  async importedUploads(uploadIds: string[]): Promise<Set<string>> {
    const { results } = await this.db
      .prepare(`SELECT upload_id FROM imported_uploads WHERE upload_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(uploadIds))
      .all<{ upload_id: string }>()
    return new Set(results.map((row) => row.upload_id))
  }

  async status(): Promise<ReindexStatus> {
    const files: ReindexStatus['files'] = { pending: 0, imported: 0, partial: 0, no_conversations: 0, failed: 0 }
    const row = await this.db
      .prepare('SELECT phase, problem, started_at, updated_at FROM reindex')
      .first<Omit<ReindexStatus, 'files'>>()
    if (!row) return { phase: 'not_started', problem: null, files, started_at: null, updated_at: null }
    const { results } = await this.db
      .prepare('SELECT status, COUNT(*) AS n FROM reindex_files GROUP BY status')
      .all<{ status: keyof typeof files; n: number }>()
    for (const { status, n } of results) files[status] = n
    const stalled = row.phase !== 'finished' && Date.now() - Date.parse(row.updated_at!) > STALLED_AFTER_MS
    if (!stalled) return { ...row, files }
    const note = `Nothing has happened since ${row.updated_at}. An admin can continue it with POST /api/admin/reindex.`
    return { ...row, files, problem: row.problem ? `${row.problem} ${note}` : note }
  }

  /** What only an administrator needs to see. */
  async details(): Promise<{ last_error: string | null; indexed: number; copied_records: number; incomplete_files: Array<{ file: string; status: string; error: string | null }> }> {
    const counts = await this.db
      .prepare(
        `SELECT (SELECT last_error FROM reindex) AS last_error,
                (SELECT COALESCE(SUM(indexed), 0) FROM reindex_files) AS indexed,
                (SELECT COUNT(*) FROM conversations WHERE uploaded_at = 0 AND ready = 1) AS copied_records`
      )
      .first<{ last_error: string | null; indexed: number; copied_records: number }>()
    const { results } = await this.db
      .prepare(
        `SELECT r2_key AS file, status, error FROM reindex_files WHERE status IN ('failed', 'partial')
         ORDER BY status, uploaded_at LIMIT ${MAX_FAILURES_SHOWN}`
      )
      .all<{ file: string; status: string; error: string | null }>()
    return { ...counts!, incomplete_files: results }
  }

  private file(key: string, set: string, ...values: unknown[]): Promise<unknown> {
    return this.db.prepare(`UPDATE reindex_files SET ${set} WHERE r2_key = ?`).bind(...values, key).run()
  }
}
