import type { Env, ImportCheckpoint, IngestionMessage, UploadProgress } from './lib/types'
import { importFile } from './lib/import-file'
import { UnusableFileError } from './lib/import-report'
import { continueDeletion, isDeletedUpload } from './lib/deletion'
import { continueReindex } from './lib/reindex'
import { logIngestionEvent } from './lib/telemetry'
import { failV2Job, processV2Ingestion, type V2IngestionPayload } from './lib/v2-ingestion'

/**
 * Queue consumer: imports uploaded conversation files and notebook sources.
 *
 * A long import continues in a new message that says where to start reading. If a
 * run fails, the queue delivers its message again; what it had already stored is
 * recognized as unchanged. Everything left out is counted in the upload status.
 */

/** How often a run stores its progress. */
const PROGRESS_INTERVAL_MS = 5000

/** `max_retries` in wrangler.toml. The first delivery is attempt 1. */
const MAX_RETRIES = 3

export async function handleIngestion(
  batch: MessageBatch<IngestionMessage>,
  env: Env
): Promise<void> {
  for (const message of batch.messages) {
    const { reindex, deletion } = message.body
    if (reindex || deletion) {
      try {
        if (reindex) await continueReindex(reindex, message.attempts, env)
        else await continueDeletion(message.attempts, message.body.retry, env)
        message.ack()
      } catch (err) {
        console.error(reindex ? 'Reindexing failed:' : 'Deleting failed:', err)
        message.retry({ delaySeconds: 30 * 10 ** (message.attempts - 1) })
      }
      continue
    }

    const maybeUploadId = message.body.uploadId ?? message.body.job_id
    const maybeR2Key = message.body.r2Key ?? message.body.r2_key
    const startTime = Date.now()

    try {
      if (!maybeUploadId || !maybeR2Key) {
        throw new Error('Invalid ingestion message: missing upload/job id or r2 key')
      }
      const uploadId = maybeUploadId
      const r2Key = maybeR2Key
      await logFailure('telemetry', () => logIngestionEvent(env, { uploadId, action: 'started' }))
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
      await logFailure('telemetry', () =>
        logIngestionEvent(env, {
          uploadId,
          action: 'completed',
          durationMs: Date.now() - startTime,
        })
      )
      message.ack()
    } catch (err) {
      console.error(`Ingestion failed for ${maybeUploadId ?? 'unknown'}:`, err)
      const unusable = err instanceof UnusableFileError
      const errorMessage = unusable ? err.message : String(err)
      const willRetry = !unusable && message.attempts <= MAX_RETRIES

      if (maybeUploadId) {
        const { job_id, source_id } = message.body
        // Each on its own: whatever fails here, the message still has to be retried.
        await logFailure('telemetry', () =>
          logIngestionEvent(env, {
            uploadId: maybeUploadId,
            action: 'failed',
            durationMs: Date.now() - startTime,
            errorMessage,
          })
        )
        await logFailure('upload status', () =>
          updateProgress(env, maybeUploadId, { status: willRetry ? 'processing' : 'failed', errorMessage })
        )
        if (job_id && !willRetry) {
          await logFailure('job status', () => failV2Job(env, job_id, source_id, errorMessage))
        }
      }

      if (unusable) message.ack()
      else message.retry()
    }
  }
}

async function importUpload(message: IngestionMessage, uploadId: string, r2Key: string, env: Env): Promise<void> {
  const progress = await getProgress(env, uploadId)
  if (progress?.status === 'completed' || (await isDeletedUpload(uploadId, r2Key, env))) return
  if (!progress) throw new Error(`No progress record for upload ${uploadId}`)

  let progressAt = Date.now()
  const result = await importFile({ r2Key, uploadId, fileName: progress.fileName }, env, {
    resume: message.resume,
    onBatch: async (position, counts) => {
      if (Date.now() - progressAt < PROGRESS_INTERVAL_MS) return
      progressAt = Date.now()
      await showProgress({ position, ...counts })
    },
  }).catch(async (err) => {
    // Deleted meanwhile, so there is nothing to report or to try again.
    if (await isDeletedUpload(uploadId, r2Key, env)) return null
    throw err
  })
  if (!result) return
  const { done, checkpoint, foundConversation } = result
  // Only for display, so a failure to store it does not stop the import.
  async function showProgress({ position, indexed, skipped }: ImportCheckpoint): Promise<void> {
    await logFailure('progress', () =>
      updateProgress(env, uploadId, {
        processedConversations: position.index,
        lastCheckpointIndex: position.index,
        indexedConversations: indexed,
        skipped,
      })
    )
  }

  if (!done) {
    await showProgress(checkpoint)
    await env.INGESTION_QUEUE.send({ uploadId, r2Key, resume: checkpoint })
    return
  }

  const total = checkpoint.position.index
  await updateProgress(env, uploadId, {
    status: foundConversation ? 'completed' : 'failed',
    errorMessage: undefined,
    totalConversations: total,
    processedConversations: total,
    indexedConversations: checkpoint.indexed,
    skipped: checkpoint.skipped,
  })
  if (!foundConversation) {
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

/**
 * KV accepts one write per second to the same key and throws above that, so a
 * failed write is tried again after a pause.
 */
async function updateProgress(
  env: Env,
  uploadId: string,
  updates: Partial<UploadProgress>
): Promise<void> {
  const current = await getProgress(env, uploadId)
  if (!current) return

  const value = JSON.stringify({ ...current, ...updates, updatedAt: new Date().toISOString() })
  for (let attempt = 1; ; attempt++) {
    try {
      return await env.KV.put(`upload:${uploadId}`, value)
    } catch (err) {
      if (attempt === 3) throw err
      await new Promise((resolve) => setTimeout(resolve, 1100))
    }
  }
}

async function logFailure(what: string, write: () => Promise<void>): Promise<void> {
  try {
    await write()
  } catch (err) {
    console.error(`Could not store the ${what}:`, err)
  }
}
