import type {
  Env,
  IngestionMessage,
  UploadProgress,
  ConversationRecord,
} from './lib/types'
import { VectorStore } from './lib/vectorize'
import { generateEmbeddings } from './lib/embeddings'
import {
  conversationText,
  extractConversation,
  type ExtractedConversation,
} from './lib/extract'
import { ImportReport, UnusableFileError } from './lib/import-report'
import { streamParseBatched, streamParseNdjsonBatched } from './lib/stream-parser'
import { logIngestionEvent } from './lib/telemetry'
import { failV2Job, processV2Ingestion, type V2IngestionPayload } from './lib/v2-ingestion'

/**
 * Queue consumer — processes uploaded conversation JSON files.
 *
 * Design constraints:
 *   - Workers memory limit: 128MB → stream-parse, never JSON.parse() the whole file
 *   - Queue consumer CPU: up to 15min → checkpoint progress in KV for resume
 *   - Batch size: 100 conversations per Vectorize upsert (aligned with PRD)
 *   - Peak memory: ~2x largest single conversation, not the entire file
 *
 * The streaming parser reads from R2 as a ReadableStream, extracting
 * top-level JSON items one at a time. Items are collected in batches
 * of 100, extracted, embedded, and upserted to Vectorize. Progress is
 * checkpointed to KV after each batch so the Queue can redeliver
 * on failure and the consumer resumes from the last checkpoint.
 * Everything left out is counted and reported in the upload status.
 */

const BATCH_SIZE = 100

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
        await processUpload(uploadId, r2Key, env, {
          notebookId: message.body.notebook_id,
          sourceId: message.body.source_id,
          contentHash: message.body.content_hash,
        })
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

interface UploadContext {
  notebookId?: string
  sourceId?: string
  contentHash?: string
}

async function processUpload(
  uploadId: string,
  r2Key: string,
  env: Env,
  context: UploadContext
): Promise<void> {
  const progress = await getProgress(env, uploadId)
  if (!progress && !context.sourceId) {
    throw new Error(`No progress record for upload ${uploadId}`)
  }

  if (progress?.status === 'completed') {
    return // Idempotent — already done
  }

  // Fetch the R2 object as a stream — never buffer the full file
  const object = await env.UPLOADS_BUCKET.get(r2Key)
  if (!object) {
    throw new Error(`R2 object not found: ${r2Key}`)
  }

  const stream = object.body
  if (!stream) {
    throw new Error(`R2 object has no body: ${r2Key}`)
  }

  // Count batches, not items: unreadable items are in no batch, so an item
  // index does not say how many batches are done.
  const resumeFromBatch =
    progress?.completedBatches ?? Math.floor((progress?.lastCheckpointIndex ?? 0) / BATCH_SIZE)
  const report = new ImportReport(
    progress?.skipped && {
      indexed: progress.indexedConversations ?? 0,
      skipped: progress.skipped,
    }
  )

  const fileName = progress?.fileName ?? r2Key.split('/').pop() ?? ''
  const isNdjson = fileName.toLowerCase().endsWith('.ndjson')
  const parseBatched = isNdjson ? streamParseNdjsonBatched : streamParseBatched

  // Stream-parse the payload, processing items in batches of 100
  const { totalItems, batchCount } = await parseBatched(
    stream,
    BATCH_SIZE,
    async (items, batchIndex, startItemIndex) => {
      // Skip batches we've already processed (resume support)
      if (batchIndex < resumeFromBatch) return

      await importBatch(items, uploadId, env, context, report)

      // Checkpoint after each batch — the resume point if we crash
      if (progress) {
        await updateProgress(env, uploadId, {
          totalConversations: null,
          processedConversations: startItemIndex + items.length,
          lastCheckpointIndex: startItemIndex + items.length,
          completedBatches: batchIndex + 1,
          ...report.checkpoint(),
        })
      }
    },
    (error, rawChunk, index) => {
      report.unreadableItem()
      console.warn(
        `Parse error at item ${index}: ${error.message} | fragment length: ${rawChunk.length}`
      )
    }
  )

  // Final status
  if (progress) {
    await updateProgress(env, uploadId, {
      status: report.foundConversation ? 'completed' : 'failed',
      errorMessage: undefined,
      totalConversations: totalItems,
      processedConversations: totalItems,
      ...report.final(),
    })
  }
  if (!report.foundConversation) {
    throw new UnusableFileError(
      'No conversations found in this file. Upload conversations.json from a ChatGPT or Claude export.'
    )
  }

  console.log(`Ingestion complete: ${uploadId} — ${totalItems} items in ${batchCount} batches`)
}

/** Extract, embed and store one batch, recording what is left out. */
async function importBatch(
  items: unknown[],
  uploadId: string,
  env: Env,
  context: UploadContext,
  report: ImportReport
): Promise<void> {
  const fresh: Array<ExtractedConversation & { text: string }> = []

  for (const item of items) {
    const conversation = extractConversation(item)
    if (!conversation) {
      report.skipConversation(readId(item), 'unrecognized_format')
      continue
    }

    // A re-import does not update what is already stored. The value is the
    // upload that stored it, so a retry of this upload is not a re-import.
    const importedBy = await env.KV.get(`processed:${conversation.id}`)
    if (importedBy && importedBy !== uploadId) {
      report.skipConversation(conversation.id, 'already_imported')
      continue
    }

    report.skipMessages(conversation.skipped)
    if (conversation.messages.length === 0) {
      report.skipConversation(conversation.id, 'no_messages')
      continue
    }
    fresh.push({ ...conversation, text: conversationText(conversation) })
  }

  if (fresh.length === 0) return

  // Generate embeddings via Workers AI
  const embeddings = await generateEmbeddings(fresh.map(({ text }) => text), env)

  // Build records and upsert to Vectorize + KV
  await new VectorStore(env).upsert(
    fresh.map((conversation, idx) => ({
      id: conversation.id,
      vector: embeddings[idx],
      record: {
        id: conversation.id,
        title: conversation.title,
        text: conversation.text,
        create_time: conversation.create_time,
        update_time: conversation.update_time,
        source: conversation.source,
        upload_id: uploadId,
        notebook_id: context.notebookId,
        source_id: context.sourceId,
        chunk_id: conversation.id,
        content_hash: context.contentHash,
      } satisfies ConversationRecord,
    }))
  )

  // Mark conversations as processed in KV
  await Promise.all(fresh.map(({ id }) => env.KV.put(`processed:${id}`, uploadId)))
  fresh.forEach(() => report.indexed())
}

// -- Helpers --

function readId(item: unknown): string | null {
  const { id, uuid } = (item ?? {}) as { id?: unknown; uuid?: unknown }
  return [id, uuid].find((value): value is string => typeof value === 'string') ?? null
}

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
