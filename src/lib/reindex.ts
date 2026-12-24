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
/** After a crash, and after any other failure, for example when R2 cannot list the files. */
const OUTAGE_SECONDS = 300
/** A run copies this many old records one by one: the free plan allows 50 D1 queries, and each takes about 7. */
const SINGLE_RECORDS_PER_RUN = 4
const FAILED = 'Something failed. The import waits and tries again. An admin can see the error at GET /api/admin/reindex.'
const CUT_SHORT = 'The import was cut short, for example because it reached a limit on memory, CPU time or D1 queries.'

/** Failures that say nothing about the file: wait and try again, however long it takes. */
const WAIT_SECONDS: Partial<Record<AiFailureCode, number>> = {
  ai_busy: 60,
  ai_quota_exceeded: 3600,
  model_retired: 3600,
  model_not_available: 3600,
}

/** Stop this run and continue later. Everyone who can search sees the message, so it must not name a file. */
class Pause extends Error {
  readonly error: string
  constructor(cause: unknown, readonly delaySeconds: number) {
    super(cause instanceof AiModelError ? cause.message : cause === CUT_SHORT ? `${CUT_SHORT} It waits and tries again.` : FAILED)
    this.error = String(cause)
  }
}

export async function startReindex(env: Env): Promise<void> {
  const run = await reindexStore(env).start()
  await env.INGESTION_QUEUE.send({ reindex: { run, step: 0 } })
}

/** How far it is. `problem` says why it waits, stands still or still has to be started. */
export async function reindexStatus(env: Env): Promise<ReindexStatus> {
  const status = await reindexStore(env).status()
  if (status.phase !== 'not_started' || (await reindexStore(env).wasReset())) return status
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

  // The last run of this message did not finish. The queue delivers it only 4 times, so do not
  // risk another crash: go on in a new message. D1 has the count of what was being tried.
  let pause = attempt > 1 ? new Pause(CUT_SHORT, OUTAGE_SECONDS) : undefined
  let batches = pause ? 0 : BATCHES_PER_RUN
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
    pause = err instanceof Pause ? err : new Pause(err, OUTAGE_SECONDS)
  }
  if (state.phase === 'finished') pause = undefined // It is done, however this run ended
  else {
    // Sent first: if this message is delivered again after that, the extra one is ignored.
    await env.INGESTION_QUEUE.send(
      { reindex: { run, step: step + 1 } },
      pause ? { delaySeconds: pause.delaySeconds } : undefined
    )
  }
  await store.endStep(run, step, pause?.message ?? null, pause?.error ?? null)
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

  if (state.reset) {
    await store.move({ run, phase: 'finished', cursor: null })
    return 1
  }
  const { records, cursor } = await readOldRecords(env, env.DB!, store, state.cursor)
  const tries = await store.recordTries(records.map((r) => recordKey(r.record)))
  // Stored after all, for example by an upload since the last try.
  const stored = records.filter((r) => r.inDatabase && tries.has(recordKey(r.record)))
  if (stored.length > 0) await store.forgetRecords(stored.map((r) => recordKey(r.record)))
  const missing = records.filter((r) => !r.inDatabase && (tries.get(recordKey(r.record)) ?? 0) < MAX_STARTS).map((r) => r.record)
  if (missing.length > 0 && state.starts >= RETRY_SECONDS.length) {
    await copyOneByOne(missing.slice(0, SINGLE_RECORDS_PER_RUN), store, env)
    // The next run reads this page again, and leaves out what is done or was given up.
    if (missing.length > SINGLE_RECORDS_PER_RUN) return BATCHES_PER_RUN
  } else if (missing.length > 0) await copyPage(missing, state, store, env)
  await store.move({ run, phase: cursor ? 'records' : 'finished', cursor })
  return 1
}

async function copy(records: ConversationRecord[], env: Env): Promise<void> {
  for (const uploadId of new Set(records.map((r) => r.upload_id))) {
    const conversations = records.filter((r) => r.upload_id === uploadId).map(asConversation)
    await orPause(importConversations(conversations, { id: uploadId, uploaded_at: 0 }, env, new ImportReport()))
  }
}

async function copyPage(records: ConversationRecord[], { run, starts }: ReindexState, store: ReindexStore, env: Env): Promise<void> {
  await store.countPageStart(run, starts + 1)
  try {
    await copy(records, env)
  } catch (err) {
    if (err instanceof Pause) await store.countPageStart(run, 0)
    throw err instanceof Pause ? err : new Pause(err, RETRY_SECONDS[starts])
  }
}

/** When a page keeps failing, this leaves out only the records that do. */
async function copyOneByOne(records: ConversationRecord[], store: ReindexStore, env: Env): Promise<void> {
  for (const record of records) {
    const key = recordKey(record)
    const starts = await store.failRecord(key, record.upload_id, CUT_SHORT)
    try {
      await copy([record], env)
      await store.forgetRecords([key])
    } catch (err) {
      if (err instanceof Pause) {
        await store.forgetRecords([key])
        throw err
      }
      console.error(`Copying ${key} failed:`, err)
      await store.noteError(key, String(err))
      if (starts < MAX_STARTS) throw new Pause(err, RETRY_SECONDS[starts - 1])
    }
  }
}

/** Returns null when no file is left. */
async function importNextFile(batches: number, store: ReindexStore, env: Env): Promise<number | null> {
  const file = await store.nextFile()
  if (!file) return null
  const key = file.r2_key
  if (file.starts >= MAX_STARTS) {
    await store.finishFile(key, 'failed', { error: file.error ?? CUT_SHORT })
    return 1
  }

  await store.countStart(key)
  let result: FileImport
  try {
    const fileName = key.split('/').slice(2).join('/')
    // After a failure, one batch at a time: what fails again then costs only its own batch.
    const max = file.starts > 0 ? 1 : batches
    result = await orPause(importFile({ r2Key: key, uploadId: file.upload_id, fileName }, env, { resume: file.checkpoint, batches: max }))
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
    throw new Pause(err, RETRY_SECONDS[file.starts] ?? 1)
  }

  if (result.done) {
    const [status, details] = outcome(result)
    // Notebook text can start like JSON does. It is not a damaged export.
    const isText = status === 'failed' && (await store.isNotebookText(key))
    await store.finishFile(key, isText ? 'no_conversations' : status, isText ? {} : details)
  }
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
    throw seconds ? new Pause(err, seconds) : err
  }
}
