import type { ImportCheckpoint } from './types'

export type ReindexPhase = 'listing' | 'files' | 'records' | 'finished'
export type FileOutcome = 'imported' | 'partial' | 'no_conversations' | 'failed'

export interface ReindexState {
  run: string
  step: number
  phase: ReindexPhase
  cursor: string | null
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
const now = () => new Date().toISOString()

/** Where a reindex is, in D1. */
export class ReindexStore {
  constructor(private readonly db: D1Database) {}

  state(): Promise<ReindexState | null> {
    return this.db.prepare('SELECT run, step, phase, cursor FROM reindex').first<ReindexState>()
  }

  /** Begin, or continue one that has not finished. Returns the new run's name. */
  async start(): Promise<string> {
    const run = crypto.randomUUID()
    const state = await this.state()
    if (state && state.phase !== 'finished') {
      // Pages are read again from the first one, because an old cursor may no longer work.
      await this.db
        .prepare('UPDATE reindex SET run = ?, step = 0, cursor = NULL, problem = NULL, updated_at = ?')
        .bind(run, now())
        .run()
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
      .prepare('UPDATE reindex SET phase = ?, cursor = ?, problem = NULL, updated_at = ? WHERE run = ?')
      .bind(phase, cursor, now(), run)
      .run()
  }

  async endStep(run: string, step: number, problem: string | null): Promise<void> {
    await this.db
      .prepare('UPDATE reindex SET step = ?, problem = ?, updated_at = ? WHERE run = ?')
      .bind(step + 1, problem, now(), run)
      .run()
  }

  async addFiles(files: Array<{ r2_key: string; upload_id: string; uploaded_at: number }>): Promise<void> {
    if (files.length === 0) return
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO reindex_files (r2_key, upload_id, uploaded_at)
         SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)`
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

  finishFile(key: string, status: FileOutcome, { indexed = 0, error = null as string | null } = {}): Promise<unknown> {
    return this.file(key, 'status = ?, indexed = max(indexed, ?), error = ?, checkpoint = NULL', status, indexed, error)
  }

  /** Which of these uploads were imported completely. */
  async importedUploads(uploadIds: string[]): Promise<Set<string>> {
    const { results } = await this.db
      .prepare(`SELECT upload_id FROM reindex_files WHERE status = 'imported' AND upload_id IN (SELECT value FROM json_each(?))`)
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
    return { ...row, files }
  }

  /** What only an administrator needs to see. */
  async details(): Promise<{ indexed: number; copied_records: number; incomplete_files: Array<{ file: string; status: string; error: string | null }> }> {
    const counts = await this.db
      .prepare(
        `SELECT (SELECT COALESCE(SUM(indexed), 0) FROM reindex_files) AS indexed,
                (SELECT COUNT(*) FROM conversations WHERE uploaded_at = 0) AS copied_records`
      )
      .first<{ indexed: number; copied_records: number }>()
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
