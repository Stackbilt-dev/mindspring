import { ConversationStore, conversationKey, vectorId } from './conversation-store'
import { DeletionStore, EVERYTHING, type DeletionJob, type DeletionPhase, type NotebookUse } from './deletion-store'
import { parseOldRecord } from './old-records'
import { OLD_RECORD_PREFIX, type ConversationRecord, type Env, type UploadProgress } from './types'

type OldRecordRef = Pick<ConversationRecord, 'id' | 'upload_id'>

/**
 * Deleting conversations, uploads, or everything (docs/design/deletion.md).
 *
 * A request hides the conversations in one transaction. The rest is done by the
 * queue consumer, which runs one message at a time, so it never works at the same
 * time as an import. Every step can be repeated: what is left to do is in D1.
 */

const PHASES: Record<'upload' | 'everything', DeletionPhase[]> = {
  upload: ['files', 'records', 'finished'],
  everything: ['files', 'uploads', 'records', 'markers', 'finished'],
}
/** The free plan allows 50 D1 queries in a run and 1,000 calls to other services. A page takes about 200. */
const STEPS_PER_RUN = 4
const KEYS_PER_PAGE = 50
const CONVERSATIONS_PER_SWEEP = 25
const MESSAGES_PER_CONVERSATION = 40
const VECTORS_PER_DELETE = 100
const RETRY_SECONDS = 300
const TIME_DIGITS = 15
/** Limits of a KV key and of a vector ID, in bytes. Nothing can be stored under a longer one. */
const MAX_KV_KEY = 512
const MAX_VECTOR_ID = 64
/** Written by versions before v0.5, one of each for every conversation. The second has its title and the start of its text. */
const MARKER_PREFIX = 'processed:'
const PREVIEW_PREFIX = 'convmeta:'

const store = (env: Env) => {
  if (!env.DB) throw new Error('The D1 binding DB is missing')
  return new DeletionStore(env.DB)
}
const bytes = (text: string) => new TextEncoder().encode(text).length
const wake = (env: Env) => env.INGESTION_QUEUE.send({ deletion: true })

/** Returns null if there is no such conversation. Deleting one again is harmless and finishes what is left. */
export async function deleteConversation(
  id: string,
  env: Env
): Promise<{ upload: { upload_id: string; file_name: string } | null; notebooks: NotebookUse[] } | null> {
  const deletions = store(env)
  const key = await conversationKey(id)
  const known = (await new ConversationStore(env.DB!).find([key])).get(key)
  const inKv = bytes(MARKER_PREFIX + id) <= MAX_KV_KEY
  const record = inKv ? await readOldRecord(id, env) : null
  if (!known && !record) return null

  await deletions.removeConversation(key, id, inKv)
  await wake(env)

  const uploadId = (known?.deleted ? '' : known?.upload_id) || record?.upload_id
  if (!uploadId) return { upload: null, notebooks: [] }
  const prefix = `uploads/${uploadId}/`
  const { objects } = await env.UPLOADS_BUCKET.list({ prefix, limit: 1 })
  return {
    upload: objects.length > 0 ? { upload_id: uploadId, file_name: objects[0].key.slice(prefix.length) } : null,
    notebooks: await deletions.notebooksUsing(uploadId),
  }
}

/** Returns null if there is no such upload. */
export async function deleteUpload(uploadId: string, env: Env): Promise<{ conversations: number; notebooks: NotebookUse[] } | null> {
  const deletions = store(env)
  const known =
    uploadId !== EVERYTHING &&
    ((await env.KV.get(`upload:${uploadId}`)) !== null ||
      (await deletions.removed(uploadId)).upload ||
      (await env.UPLOADS_BUCKET.list({ prefix: `uploads/${uploadId}/`, limit: 1 })).objects.length > 0 ||
      (await deletions.hasConversations(uploadId)))
  if (!known) return null
  const notebooks = await deletions.notebooksUsing(uploadId)
  const conversations = await deletions.removeUpload(uploadId)
  await wake(env)
  return { conversations, notebooks }
}

/** Notebooks stay, with the files they use. */
export async function deleteEverything(env: Env): Promise<{ conversations: number; kept: { notebooks: number; files: number } }> {
  const conversations = await store(env).removeEverything()
  await wake(env)
  return { conversations, kept: await store(env).kept() }
}

/** Let one conversation that was deleted by itself, or all with null, be imported again. Returns how many. */
export const forgetDeleted = async (id: string | null, env: Env) => store(env).forget(id === null ? null : await conversationKey(id))

export const deletionStatus = (env: Env) => store(env).status()

/** Whether this file was deleted, or is only still there for a notebook, so that it must not be imported. */
export async function isDeletedUpload(uploadId: string, r2Key: string, env: Env): Promise<boolean> {
  const { upload, everything } = await store(env).removed(uploadId)
  if (upload) {
    // A large upload can be completed after it was deleted. Then its file is there again.
    if (await env.UPLOADS_BUCKET.head(r2Key)) await deleteUpload(uploadId, env)
    return true
  }
  if (everything === null) return false
  const file = await env.UPLOADS_BUCKET.head(r2Key)
  return !file || file.uploaded.getTime() / 1000 <= everything
}

/**
 * Try again in a while, in place of any other retry that is waiting. Otherwise each
 * request made during a failure would add one more that tries every few minutes.
 *
 * It is sent once, because more would multiply while D1 is down. It replaces the others
 * only after that. So whatever fails, one that still counts is waiting.
 *
 * `previous` is the retry that this one follows, if any.
 */
async function tryLater(previous: string | undefined, deletions: DeletionStore, env: Env): Promise<void> {
  // Sorted by time, and always after the previous one, whatever the clock says. The random
  // part decides between two of the same millisecond.
  const time = Math.max(Date.now(), Number(previous?.slice(0, TIME_DIGITS) ?? 0) + 1)
  const retry = `${String(time).padStart(TIME_DIGITS, '0')}-${crypto.randomUUID()}`
  await env.INGESTION_QUEUE.send({ deletion: true, retry }, { delaySeconds: RETRY_SECONDS })
  try {
    await deletions.expectRetry(retry)
  } catch (err) {
    console.error('Could not store which retry is the newest:', err) // Then older ones count too
  }
}

/** Handle one queue message. If this throws, the queue should deliver the message again. */
export async function continueDeletion(attempt: number, retry: string | undefined, env: Env): Promise<void> {
  const deletions = store(env)
  // The queue delivers a message only 4 times. After a run that was killed, go on in a new one.
  if (attempt > 1) return tryLater(retry, deletions, env)
  if (retry && !(await deletions.isExpected(retry))) return
  try {
    for (let step = 0; step < STEPS_PER_RUN; step++) {
      const starts = await deletions.countStart()
      // After a failure, less at a time.
      const more = await advance(deletions, starts > 2 ? 1 : starts > 1 ? 5 : KEYS_PER_PAGE, env)
      await deletions.note(null)
      if (!more) return
    }
  } catch (err) {
    console.error('Deleting failed:', err)
    await deletions.note(String(err))
    return tryLater(retry, deletions, env)
  }
  await wake(env)
}

/** Do the next piece of work. Returns false if there is none. */
async function advance(deletions: DeletionStore, atOnce: number, env: Env): Promise<boolean> {
  const limit = Math.min(atOnce, CONVERSATIONS_PER_SWEEP)
  const keys = await deletions.keysToSweep(limit)
  if (keys.length > 0) {
    const vectors = await deletions.sweep(keys, limit * MESSAGES_PER_CONVERSATION)
    for (let i = 0; i < vectors.length; i += VECTORS_PER_DELETE) {
      await env.CONVERSATION_INDEX.deleteByIds(vectors.slice(i, i + VECTORS_PER_DELETE).map(vectorId))
    }
    await deletions.swept(keys, vectors)
    return true
  }

  const ids = await deletions.oldRecordsToDelete(atOnce)
  if (ids.length > 0) {
    const records = await Promise.all(ids.map((id) => readOldRecord(id, env)))
    await deleteOldRecords(records.filter((record) => record !== null), env)
    // The others can be there without a record.
    for (const id of ids.filter((_, i) => !records[i])) await deleteBesideRecord(id, env)
    await deletions.oldRecordsDeleted(ids)
    return true
  }

  const job = await deletions.nextJob()
  if (!job) return false
  const cursor = await WORK[job.phase](job, deletions, atOnce, env)
  const phases = PHASES[job.target === EVERYTHING ? 'everything' : 'upload']
  if (cursor !== null) await deletions.move(job, job.phase, cursor || null)
  else await deletions.move(job, phases[phases.indexOf(job.phase) + 1], null)
  return true
}

type Work = (job: DeletionJob, deletions: DeletionStore, atOnce: number, env: Env) => Promise<string | null>

/** One page of each phase. Returns where to go on ('' for the first page again), or null when the phase is done. */
const WORK: Record<DeletionPhase, Work> = {
  async files({ target, requested_at, cursor }, deletions, _, env) {
    const all = target === EVERYTHING
    const page = await env.UPLOADS_BUCKET.list({ prefix: all ? 'uploads/' : `uploads/${target}/`, ...(cursor ? { cursor } : {}) })
    let keys = page.objects.filter((file) => !all || file.uploaded.getTime() / 1000 <= requested_at).map((file) => file.key)
    if (all && keys.length > 0) {
      const used = await deletions.usedFiles(keys)
      keys = keys.filter((key) => !used.has(key))
    }
    if (keys.length > 0) {
      await env.UPLOADS_BUCKET.delete(keys)
      return cursor ?? '' // The same page again, now with the files that come after
    }
    if (page.truncated) return page.cursor
    if (!all) await env.KV.delete(`upload:${target}`)
    return null
  },

  /** The status of each upload, which has its file name. */
  async uploads({ requested_at, cursor }, _, atOnce, env) {
    const { items, next } = await readKeys('upload:', cursor, atOnce, env, (name, value) => {
      const upload = parseProgress(value)
      return { name, file: upload?.r2Key, isNew: upload !== null && Date.parse(upload.createdAt) / 1000 > requested_at }
    })
    for (const { name, file, isNew } of items) {
      // A file that is still there is used by a notebook, or was completed after the request.
      if (!isNew && !(file && (await env.UPLOADS_BUCKET.head(file)))) await env.KV.delete(name)
    }
    return next
  },

  /** Conversations as versions before v0.5 stored them. Notebook chunks have the same prefix. */
  async records({ target, cursor }, deletions, atOnce, env) {
    const { items, next } = await readKeys(OLD_RECORD_PREFIX, cursor, atOnce, env, (name, value): OldRecordRef | null => {
      const record = parseOldRecord(name, value)
      return record && { id: record.id, upload_id: record.upload_id } // Without the text, which can be large
    })
    const records = items.filter((record) => record !== null)
    if (target === EVERYTHING) {
      await deleteOldRecords(records, env)
      return next
    }
    const keys = await Promise.all(records.map((record) => conversationKey(record.id)))
    const deleted = await deletions.deletedRecords(records.map((record, i) => ({ key: keys[i], upload_id: record.upload_id })))
    await deleteOldRecords(records.filter((_, i) => deleted.has(keys[i])), env)
    return next
  },

  /** Markers and then previews of which the record is gone. The place to go on starts with the prefix. */
  async markers({ cursor }, _, __, env) {
    const prefix = cursor?.startsWith(PREVIEW_PREFIX) ? PREVIEW_PREFIX : MARKER_PREFIX
    const from = cursor?.slice(prefix.length)
    const page = await env.KV.list({ prefix, limit: KEYS_PER_PAGE, ...(from ? { cursor: from } : {}) })
    await Promise.all(page.keys.map(({ name }) => env.KV.delete(name)))
    if (!page.list_complete) return prefix + page.cursor
    return prefix === MARKER_PREFIX ? PREVIEW_PREFIX : null
  },

  async finished() {
    return null
  },
}

/** One page of KV keys with this prefix. Values can be large, so only a few are in memory at a time. */
async function readKeys<T>(
  prefix: string,
  cursor: string | null,
  atOnce: number,
  env: Env,
  read: (name: string, value: string | null) => T
): Promise<{ items: T[]; next: string | null }> {
  const page = await env.KV.list({ prefix, limit: KEYS_PER_PAGE, ...(cursor ? { cursor } : {}) })
  const items: T[] = []
  for (let i = 0; i < page.keys.length; i += atOnce) {
    items.push(...(await Promise.all(page.keys.slice(i, i + atOnce).map(async ({ name }) => read(name, await env.KV.get(name))))))
  }
  return { items, next: page.list_complete ? null : page.cursor }
}

const readOldRecord = async (id: string, env: Env) => parseOldRecord(OLD_RECORD_PREFIX + id, await env.KV.get(OLD_RECORD_PREFIX + id))

/** The record goes last: as long as it is there, a second try finds the rest. */
async function deleteOldRecords(records: OldRecordRef[], env: Env): Promise<void> {
  const vectors = records.map((record) => record.id).filter((id) => bytes(id) <= MAX_VECTOR_ID)
  if (vectors.length > 0) await env.VECTORIZE.deleteByIds(vectors)
  for (const { id } of records) {
    await deleteBesideRecord(id, env)
    await env.KV.delete(OLD_RECORD_PREFIX + id)
  }
}

async function deleteBesideRecord(id: string, env: Env): Promise<void> {
  await env.KV.delete(MARKER_PREFIX + id)
  await env.KV.delete(PREVIEW_PREFIX + id)
}

function parseProgress(value: string | null): UploadProgress | null {
  try {
    return value && JSON.parse(value)
  } catch {
    return null // Unreadable, so nothing can use it
  }
}
