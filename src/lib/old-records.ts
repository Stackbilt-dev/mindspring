import { ConversationStore, conversationKey } from './conversation-store'
import { DeletionStore } from './deletion-store'
import type { ExtractedConversation } from './extract'
import type { ReindexStore } from './reindex-store'
import { OLD_RECORD_PREFIX, type ConversationRecord, type Env } from './types'

/** Each record takes one read, and a run of 10 pages may make 1,000 KV calls. */
const RECORDS_PER_PAGE = 50
export const recordKey = ({ id }: ConversationRecord) => OLD_RECORD_PREFIX + id

export interface OldRecord {
  record: ConversationRecord
  /** Nothing to copy: its conversation is in D1, complete or from a file, or was deleted. */
  inDatabase: boolean
  /** It is safe to delete the old vector: the conversation can be found without it. */
  replaced: boolean
}

/**
 * One page of the conversations that versions before v0.5 stored in KV. Notebook
 * chunks have the same prefix and are left out.
 */
export async function readOldRecords(
  env: Env,
  db: D1Database,
  reindex: ReindexStore,
  cursor: string | null
): Promise<{ records: OldRecord[]; cursor: string | null }> {
  const page = await env.KV.list({ prefix: OLD_RECORD_PREFIX, limit: RECORDS_PER_PAGE, ...(cursor ? { cursor } : {}) })
  const values = await Promise.all(page.keys.map(async ({ name }) => parseOldRecord(name, await env.KV.get(name))))
  const records = values.filter((record) => record !== null)

  const keys = await Promise.all(records.map((record) => conversationKey(record.id)))
  const stored = await new ConversationStore(db).find(keys)
  const imported = await reindex.importedUploads([...new Set(records.map((record) => record.upload_id))])
  // KV can still show a record for a while after it was deleted.
  const deleted = await new DeletionStore(db).deletedRecords(records.map((record, i) => ({ key: keys[i], upload_id: record.upload_id })))
  return {
    records: records.map((record, i) => {
      const known = stored.get(keys[i])
      // The old version made up an ID when the export had none. Such a conversation is in D1
      // under another ID, so what counts is that its whole file was imported.
      const done = imported.has(record.upload_id) || deleted.has(keys[i])
      return {
        record,
        inDatabase: done || (known !== undefined && (known.ready === 1 || known.uploaded_at > 0)),
        replaced: done || known?.ready === 1,
      }
    }),
    cursor: page.list_complete ? null : page.cursor,
  }
}

/** Returns null for a notebook chunk, and for what cannot be read. */
export function parseOldRecord(name: string, value: string | null): ConversationRecord | null {
  if (value === null) return null
  let record: Partial<ConversationRecord> | null
  try {
    record = JSON.parse(value)
  } catch (err) {
    console.error(`The record ${name} is not JSON:`, err)
    return null
  }
  const isConversation = (record?.source === 'gpt' || record?.source === 'claude') && !record.notebook_id
  if (!isConversation || typeof record?.text !== 'string') return null
  const { title = 'Untitled Conversation', upload_id = '' } = record
  return { ...(record as ConversationRecord), title, upload_id, id: name.slice(OLD_RECORD_PREFIX.length) }
}

/**
 * An old record as a conversation with one message, because it has no message
 * structure. Import it with upload time 0: with no update time either, it loses
 * against every version that comes from a file.
 */
export function asConversation({ id, title, text, source, create_time }: ConversationRecord): ExtractedConversation {
  const heading = `Title: ${title}\n\n`
  const message = text.startsWith(heading) ? text.slice(heading.length) : text
  return {
    id,
    title,
    source: source === 'claude' ? 'claude' : 'gpt',
    create_time: Number.isFinite(create_time) ? create_time : null,
    update_time: 0,
    messages: [{ id: 'old-record', role: 'conversation', text: message, create_time: null, position: 0 }],
    skipped: {},
  }
}
