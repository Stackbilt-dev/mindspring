import type { Env, IngestionMessage, UploadProgress } from './lib/types'
import { importItems } from './lib/conversation-import'
import { ImportReport, UnusableFileError } from './lib/import-report'
import { parseJsonItems, parseNdjsonItems } from './lib/stream-parser'
import { logIngestionEvent } from './lib/telemetry'
import { failV2Job, processV2Ingestion, type V2IngestionPayload } from './lib/v2-ingestion'

/**
 * Queue consumer: imports uploaded conversation files and notebook sources.
 *
 * A Worker has 128 MB of memory, so a file is parsed as a stream and handled in
 * batches. A run also has limits on time, CPU and calls to other services, so a
 * long import continues in a new message that says where to start reading. If a
 * run fails, the queue delivers its message again; what it had already stored is
 * recognized as unchanged. Everything left out is counted in the upload status.
 */

const BATCH_ITEMS = 100
const BATCH_BYTES = 8 * 1024 * 1024
const BATCHES_PER_RUN = 10

/** `max_retries` in wrangler.toml. The first delivery is attempt 1. */
const MAX_RETRIES = 3

export async function handleIngestion(
  batch: MessageBatch<IngestionMessage>,
  env: Env
): Promise<void> {
  for (const message of batch.messages) {
    const maybeUploadId = message.body.uploadId ?? message.body.job_id
    const maybeR2Key = message.body.r2Key ?? message.body.r2_key
    const startTime = Date.now()

    try {
      if (!maybeUploadId || !maybeR2Key) {
        throw new Error('Invalid ingestion message: missing upload/job id or r2 key')
      }
      const uploadId = maybeUploadId
      const r2Key = maybeR2Key
      await logIngestionEvent(env, { uploadId, action: 'started' })
      if (
        message.body.job_id &&
        message.body.workspace_id &&
        message.body.notebook_id &&
        message.body.source_id &&
        message.body.r2_key &&
        message.body.parser_type
      ) {
        await processV2Ingestion(env, {
          job_id: message.body.job_id,
          workspace_id: message.body.workspace_id,
          notebook_id: message.body.notebook_id,
          source_id: message.body.source_id,
          r2_key: message.body.r2_key,
          parser_type: message.body.parser_type,
          content_hash: message.body.content_hash ?? '',
        } satisfies V2IngestionPayload)
      } else {
        await importUpload(message.body, uploadId, r2Key, env)
      }
      await logIngestionEvent(env, {
        uploadId,
        action: 'completed',
        durationMs: Date.now() - startTime,
      })
      message.ack()
    } catch (err) {
      console.error(`Ingestion failed for ${maybeUploadId ?? 'unknown'}:`, err)
      const unusable = err instanceof UnusableFileError
      const errorMessage = unusable ? err.message : String(err)
      const willRetry = !unusable && message.attempts <= MAX_RETRIES

      if (maybeUploadId) {
        await logIngestionEvent(env, {
          uploadId: maybeUploadId,
          action: 'failed',
          durationMs: Date.now() - startTime,
          errorMessage,
        })

        await updateProgress(env, maybeUploadId, {
          status: willRetry ? 'processing' : 'failed',
          errorMessage,
        })
        if (message.body.job_id && !willRetry) {
          await failV2Job(env, message.body.job_id, message.body.source_id, errorMessage)
        }
      }

      if (unusable) message.ack()
      else message.retry()
    }
  }
}

async function importUpload(message: IngestionMessage, uploadId: string, r2Key: string, env: Env): Promise<void> {
  const progress = await getProgress(env, uploadId)
  if (!progress) throw new Error(`No progress record for upload ${uploadId}`)
  if (progress.status === 'completed') return

  const { resume } = message
  const offset = resume?.position.offset ?? 0
  const object = await env.UPLOADS_BUCKET.get(r2Key, offset > 0 ? { range: { offset } } : undefined)
  if (!object) throw new Error(`R2 object not found: ${r2Key}`)

  const parse = progress.fileName.toLowerCase().endsWith('.ndjson') ? parseNdjsonItems : parseJsonItems
  const report = new ImportReport(resume)
  let position = resume?.position
  let batch: unknown[] = []
  let batchStart = offset
  let batches = 0

  const storeBatch = async () => {
    await importItems(batch, uploadId, env, report)
    batch = []
    batches++
    await updateProgress(env, uploadId, {
      processedConversations: position?.index ?? 0,
      lastCheckpointIndex: position?.index ?? 0,
      indexedConversations: report.counts.indexed,
      skipped: report.counts.skipped,
    })
  }

  for await (const { index, value, next } of parse(object.body, position)) {
    position = next
    if ('error' in value) {
      report.skipConversation(null, 'unreadable_json')
      console.warn(`Unreadable item ${index} in ${uploadId}: ${value.error.name}`)
    } else {
      batch.push(value.item)
    }
    if (batch.length < BATCH_ITEMS && next.offset - batchStart < BATCH_BYTES) continue

    await storeBatch()
    batchStart = next.offset
    if (batches === BATCHES_PER_RUN) {
      await env.INGESTION_QUEUE.send({ uploadId, r2Key, resume: { position: next, ...report.counts } })
      return
    }
  }
  if (batch.length > 0) await storeBatch()

  const total = position?.index ?? 0
  await updateProgress(env, uploadId, {
    status: report.foundConversation ? 'completed' : 'failed',
    errorMessage: undefined,
    totalConversations: total,
    processedConversations: total,
    indexedConversations: report.counts.indexed,
    skipped: report.counts.skipped,
  })
  if (!report.foundConversation) {
    throw new UnusableFileError(
      'No conversations found in this file. Upload conversations.json from a ChatGPT or Claude export.'
    )
  }
}

// -- Helpers --

async function getProgress(
  env: Env,
  uploadId: string
): Promise<UploadProgress | null> {
  const raw = await env.KV.get(`upload:${uploadId}`)
  return raw ? JSON.parse(raw) : null
}

async function updateProgress(
  env: Env,
  uploadId: string,
  updates: Partial<UploadProgress>
): Promise<void> {
  const current = await getProgress(env, uploadId)
  if (!current) return

  const updated: UploadProgress = {
    ...current,
    ...updates,
    updatedAt: new Date().toISOString(),
  }
  await env.KV.put(`upload:${uploadId}`, JSON.stringify(updated))
}
