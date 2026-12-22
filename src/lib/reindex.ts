import { AiModelError, type AiFailureCode } from './ai-error'
import { importConversations } from './conversation-import'
import { BATCHES_PER_RUN, importFile, type FileImport } from './import-file'
import { ImportReport, UnusableFileError } from './import-report'
import { asConversation, readOldRecords, recordKey } from './old-records'
import { ReindexStore, type FileOutcome, type ReindexState, type ReindexStatus } from './reindex-store'
import type { ConversationRecord, Env, IngestionMessage } from './types'

/**
 * Imports every stored upload again, one file at a time, oldest first, and then
 * copies the conversations that only an old KV record still has
 * (docs/design/conversation-storage.md).
 *
 * One queue message at a time does the work and sends the next one, so other
 * uploads get their turn. What is done is in D1: a message that is delivered
 * twice, or belongs to an earlier start, changes nothing.
 */

const MAX_STARTS = 3
/** Before the second and the third try. After that there is nothing to wait for. */
const RETRY_SECONDS = [30, 600]
/** After any other failure, for example when R2 cannot list the files. */
const OUTAGE_SECONDS = 300
const STOPPED = 'The import stopped without an error, for example because it ran out of memory or CPU time.'

/** Failures that say nothing about the file: wait and try again, however long it takes. */
const WAIT_SECONDS: Partial<Record<AiFailureCode, number>> = {
  ai_busy: 60,
  ai_quota_exceeded: 3600,
  model_retired: 3600,
  model_not_available: 3600,
}

/** Stop this run and continue later. */
class Pause extends Error {
  constructor(message: string, readonly delaySeconds: number) {
    super(message)
  }
}

export async function startReindex(env: Env): Promise<void> {
  const run = await reindexStore(env).start()
  await env.INGESTION_QUEUE.send({ reindex: { run, step: 0 } })
}

/** How far it is. `problem` says why it waits, stands still or still has to be started. */
export async function reindexStatus(env: Env): Promise<ReindexStatus> {
  const status = await reindexStore(env).status()
  if (status.phase !== 'not_started') return status
  // Only versions before v0.5 wrote these keys.
  const { keys } = await env.KV.list({ prefix: 'processed:', limit: 1 })
  const problem = 'Conversations from an earlier version still have to be imported again. An admin can start this with POST /api/admin/reindex.'
  return keys.length > 0 ? { ...status, problem } : status
}

export function reindexStore(env: Env): ReindexStore {
  if (!env.DB) throw new Error('The D1 binding DB is missing')
  return new ReindexStore(env.DB)
}

/** Handle one queue message. If this throws, the queue should deliver the message again. */
export async function continueReindex(
  { run, step }: NonNullable<IngestionMessage['reindex']>,
  attempt: number,
  env: Env
): Promise<void> {
  const store = reindexStore(env)
  let state = await store.state()
  if (!state || state.run !== run || step < state.step) return

  // After a crash, do a little at a time: what crashes it again is then alone in its message.
  let batches = attempt > 1 ? 1 : BATCHES_PER_RUN
  let pause: Pause | undefined
  try {
    while (batches > 0 && state.phase !== 'finished') {
      batches -= await advance(state, batches, store, env)
      const next = await store.state()
      if (next?.run !== run) return
      state = next
    }
  } catch (err) {
    // The reason has to be visible in the status. If it cannot be stored either, the queue tries again.
    if (!(err instanceof Pause)) console.error('Reindexing failed:', err)
    pause = err instanceof Pause ? err : new Pause(String(err), OUTAGE_SECONDS)
  }
  if (state.phase !== 'finished') {
    // Sent first: if this message is delivered again after that, the extra one is ignored.
    await env.INGESTION_QUEUE.send(
      { reindex: { run, step: step + 1 } },
      pause ? { delaySeconds: pause.delaySeconds } : undefined
    )
  }
  await store.endStep(run, step, pause?.message ?? null)
}

/** Do the next piece of work. Returns how many batches it counts for. */
async function advance(state: ReindexState, batches: number, store: ReindexStore, env: Env): Promise<number> {
  const { run } = state
  if (state.phase === 'listing') {
    const page = await env.UPLOADS_BUCKET.list({ prefix: 'uploads/', ...(state.cursor ? { cursor: state.cursor } : {}) })
    await store.addFiles(
      page.objects.map(({ key, uploaded }) => ({ r2_key: key, upload_id: key.split('/')[1], uploaded_at: uploaded.getTime() / 1000 }))
    )
    if (page.truncated) await store.move({ run, phase: 'listing', cursor: page.cursor })
    else await store.move({ run, phase: (await store.nextFile()) ? 'files' : 'records', cursor: null })
    return 1
  }

  if (state.phase === 'files') {
    const used = await importNextFile(batches, store, env)
    // Files may have been uploaded meanwhile, so list them again.
    if (used === null) await store.move({ run, phase: 'listing', cursor: null })
    return used ?? 0
  }

  const { records, cursor } = await readOldRecords(env, env.DB!, store, state.cursor)
  const failed = await store.failedRecords(records.map((r) => recordKey(r.record)))
  const missing = records.filter((r) => !r.inDatabase && !failed.has(recordKey(r.record))).map((r) => r.record)
  await copyRecords(missing, state, store, env)
  await store.move({ run, phase: cursor ? 'records' : 'finished', cursor })
  return 1
}

/** Copy a page of old records. If that keeps failing, copy them one by one and leave out what fails. */
async function copyRecords(records: ConversationRecord[], { run, starts }: ReindexState, store: ReindexStore, env: Env): Promise<void> {
  const copy = async (some: ConversationRecord[]) => {
    for (const uploadId of new Set(some.map((r) => r.upload_id))) {
      const conversations = some.filter((r) => r.upload_id === uploadId).map(asConversation)
      await orPause(importConversations(conversations, { id: uploadId, uploaded_at: 0 }, env, new ImportReport()))
    }
  }
  if (records.length === 0) return

  if (starts < RETRY_SECONDS.length) {
    await store.countPageStart(run, starts + 1)
    try {
      return await copy(records)
    } catch (err) {
      if (err instanceof Pause) await store.countPageStart(run, 0)
      throw err instanceof Pause ? err : new Pause(String(err), RETRY_SECONDS[starts])
    }
  }
  for (const record of records) {
    const key = recordKey(record)
    await store.failRecord(key, record.upload_id, STOPPED)
    try {
      await copy([record])
      await store.forgetRecord(key)
    } catch (err) {
      if (err instanceof Pause) {
        await store.forgetRecord(key)
        throw err
      }
      console.error(`Copying ${key} failed:`, err)
      await store.noteError(key, String(err))
    }
  }
}

/** Returns null when no file is left. */
async function importNextFile(batches: number, store: ReindexStore, env: Env): Promise<number | null> {
  const file = await store.nextFile()
  if (!file) return null
  const key = file.r2_key
  if (file.starts >= MAX_STARTS) {
    await store.finishFile(key, 'failed', { error: file.error ?? STOPPED })
    return 1
  }

  await store.countStart(key)
  let result: FileImport
  try {
    const fileName = key.split('/').slice(2).join('/')
    result = await orPause(importFile({ r2Key: key, uploadId: file.upload_id, fileName }, env, { resume: file.checkpoint, batches }))
  } catch (err) {
    if (err instanceof UnusableFileError) {
      await store.finishFile(key, 'no_conversations')
      return 1
    }
    if (err instanceof Pause) {
      await store.forgetStarts(key)
      throw err
    }
    console.error(`Reindexing ${file.upload_id} failed:`, err)
    await store.noteError(key, String(err))
    throw new Pause(String(err), RETRY_SECONDS[file.starts] ?? 1)
  }

  if (result.done) await store.finishFile(key, ...outcome(result))
  else await store.saveCheckpoint(key, result.checkpoint)
  return Math.max(result.batches, 1)
}

function outcome({ foundConversation, checkpoint }: FileImport): [FileOutcome, { indexed: number; error?: string }] {
  const { indexed, skipped } = checkpoint
  const { unreadable_json, unrecognized_format } = skipped.conversations
  if (!foundConversation) {
    return unreadable_json ? ['failed', { indexed, error: 'Nothing in this file could be read. It may be damaged.' }] : ['no_conversations', { indexed }]
  }
  return [unreadable_json || unrecognized_format ? 'partial' : 'imported', { indexed }]
}

async function orPause<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (err) {
    const seconds = err instanceof AiModelError ? WAIT_SECONDS[err.code] : undefined
    throw seconds ? new Pause((err as Error).message, seconds) : err
  }
}
