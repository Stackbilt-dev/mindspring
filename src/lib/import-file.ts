import { importItems } from './conversation-import'
import { ImportReport } from './import-report'
import { parseJsonItems, parseNdjsonItems, type ParsePosition } from './stream-parser'
import type { Env, ImportCheckpoint, ImportSkipped } from './types'

const BATCH_ITEMS = 100
const BATCH_BYTES = 8 * 1024 * 1024

/** A run has limits on time, CPU and calls to other services, so it stops after this many batches. */
export const BATCHES_PER_RUN = 10

export interface FileImport {
  /** Whether the end of the file was reached. If not, continue at `checkpoint`. */
  done: boolean
  checkpoint: ImportCheckpoint
  foundConversation: boolean
  batches: number
}

/**
 * Import the conversations in a stored file, as a stream, because a Worker has
 * 128 MB of memory. Safe to repeat: what is already stored is recognized.
 */
export async function importFile(
  file: { r2Key: string; uploadId: string; fileName: string },
  env: Env,
  options: {
    resume?: ImportCheckpoint | null
    batches?: number
    onBatch?: (position: ParsePosition, counts: { indexed: number; skipped: ImportSkipped }) => Promise<void>
  } = {}
): Promise<FileImport> {
  const { resume, batches: maxBatches = BATCHES_PER_RUN, onBatch } = options
  const offset = resume?.position.offset ?? 0
  const object = await env.UPLOADS_BUCKET.get(file.r2Key, offset > 0 ? { range: { offset } } : undefined)
  if (!object) throw new Error(`R2 object not found: ${file.r2Key}`)

  const parse = file.fileName.toLowerCase().endsWith('.ndjson') ? parseNdjsonItems : parseJsonItems
  // R2's time and not the upload record's: a reindex sorts files by it, and has no record for some.
  const upload = { id: file.uploadId, uploaded_at: object.uploaded.getTime() / 1000 }
  const report = new ImportReport(resume ?? undefined)
  let position: ParsePosition = resume?.position ?? { offset: 0, index: 0, root: null }
  let batch: unknown[] = []
  let batchStart = offset
  let batches = 0
  const result = (done: boolean): FileImport => ({
    done,
    checkpoint: { position, ...report.counts },
    foundConversation: report.foundConversation,
    batches,
  })

  for await (const { index, value, next } of parse(object.body, position)) {
    position = next
    if ('error' in value) {
      report.skipConversation(null, 'unreadable_json')
      console.warn(`Unreadable item ${index} in ${file.uploadId}: ${value.error.name}`)
    } else {
      batch.push(value.item)
    }
    if (batch.length < BATCH_ITEMS && next.offset - batchStart < BATCH_BYTES) continue

    await importItems(batch, upload, env, report)
    batch = []
    batchStart = next.offset
    batches++
    await onBatch?.(position, report.counts)
    // At the end of the file there is nothing to continue with, and R2 rejects such a range.
    if (batches >= maxBatches && next.offset < object.size) return result(false)
  }
  if (batch.length > 0) {
    await importItems(batch, upload, env, report)
    batches++
  }
  return result(true)
}
