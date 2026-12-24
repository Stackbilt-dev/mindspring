import { avoidSplitPair, type Chunk } from './chunk'
import type { ExtractedConversation } from './extract'
import { RESET_AT } from './deletion-store'
import { sha256Hex } from './hash'

/** A conversation ready to be written: keyed, hashed and chunked. */
export interface PreparedConversation extends ExtractedConversation {
  id: string
  key: string
  content_hash: string
  chunks: Array<Chunk & { metadata: ChunkMetadata; text_hash: string }>
}

/**
 * What Vectorize can filter by. Each property needs a metadata index from before the
 * vector was stored (tools/setup.mjs), so a new one also means storing every vector again.
 */
export type ChunkMetadata = { source: ExtractedConversation['source']; create_time?: number }

export interface StoredConversation {
  key: string
  content_hash: string
  update_time: number
  upload_id: string
  uploaded_at: number
  ready: number
  /** 1 for a conversation that the user deleted. Then only `key` is set. */
  deleted: number
}

export interface Upload {
  id: string
  /** Seconds since 1970. */
  uploaded_at: number
}

export interface ChunkRef {
  conversation_key: string
  n: number
}

/**
 * D1 allows 2,000,000 bytes per row and per bound string. JSON needs at most
 * 6 bytes for a character, so a part of a message stays under that by itself.
 */
const MAX_PART_CHARS = 250_000
const MAX_JSON_CHARS = 500_000
const PREVIEW_CHARS = 300

/** Vector IDs may be 64 bytes long: 32 characters, a colon and a number. */
export const vectorId = ({ conversation_key, n }: ChunkRef) => `${conversation_key}:${n}`
export function parseVectorId(id: string): ChunkRef {
  const [conversation_key, n] = id.split(':')
  return { conversation_key, n: Number(n) }
}
export const conversationKey = async (id: string) => (await sha256Hex(id)).slice(0, 32)

const KEYS = 'IN (SELECT value FROM json_each(?))'
/** Fails, and so undoes the whole transaction, because there is a row 1 already. */
const REFUSE_DELETED_UPLOAD = `INSERT INTO deletion_state (id)
  SELECT 1 WHERE ?1 <= ${RESET_AT} OR EXISTS (SELECT 1 FROM deletion_jobs WHERE target = ?2)`

export class ConversationStore {
  constructor(private readonly db: D1Database) {}

  async find(keys: string[]): Promise<Map<string, StoredConversation>> {
    const json = JSON.stringify(keys)
    const { results } = await this.db
      .prepare(
        `SELECT key, content_hash, update_time, upload_id, uploaded_at, ready, 0 AS deleted
         FROM conversations WHERE key ${KEYS}
         UNION ALL SELECT key, '', 0, '', 0, 0, 1 FROM deleted_conversations WHERE key ${KEYS}`
      )
      .bind(json, json)
      .all<StoredConversation>()
    return new Map(results.map((row) => [row.key, row]))
  }

  /**
   * Replace conversations in one transaction and mark them not ready.
   *
   * A chunk whose text and metadata did not change keeps its `embedded` flag. Chunks past the
   * new end are listed as stale vectors.
   *
   * Throws, and changes nothing, if the upload was deleted while this import was
   * running: writing first would destroy the version of an older upload.
   */
  async replace(conversations: PreparedConversation[], upload: Upload): Promise<void> {
    if (conversations.length === 0) return
    const keys = JSON.stringify(conversations.map((c) => c.key))
    const sizes = JSON.stringify(conversations.map((c) => [c.key, c.chunks.length]))
    const now = Date.now() / 1000
    const beyondEnd = `EXISTS (
      SELECT 1 FROM json_each(?) AS size
      WHERE size.value ->> 0 = conversation_key AND n >= size.value ->> 1)`

    await this.db.batch([
      this.db.prepare(REFUSE_DELETED_UPLOAD).bind(upload.uploaded_at, upload.id),
      this.db
        .prepare(`INSERT OR IGNORE INTO stale_vectors SELECT conversation_key, n FROM conversation_chunks WHERE conversation_key ${KEYS} AND ${beyondEnd}`)
        .bind(keys, sizes),
      this.db
        .prepare(`DELETE FROM conversation_chunks WHERE conversation_key ${KEYS} AND ${beyondEnd}`)
        .bind(keys, sizes),
      this.db.prepare(`DELETE FROM messages WHERE conversation_key ${KEYS}`).bind(keys),
      ...this.insertAll(
        `INSERT INTO conversations (key, id, title, source, create_time, update_time, content_hash, upload_id, uploaded_at)`,
        conversations.map((c) => [c.key, c.id, c.title, c.source, c.create_time ?? now, c.update_time, c.content_hash, upload.id, upload.uploaded_at]),
        `ON CONFLICT (key) DO UPDATE SET title = excluded.title, source = excluded.source,
           create_time = excluded.create_time, update_time = excluded.update_time,
           content_hash = excluded.content_hash, upload_id = excluded.upload_id,
           uploaded_at = excluded.uploaded_at, ready = 0`
      ),
      ...this.insertAll(
        `INSERT INTO messages (conversation_key, position, part, id, role, text, create_time)`,
        conversations.flatMap(messageRows)
      ),
      ...this.insertAll(
        `INSERT INTO conversation_chunks (conversation_key, n, first_position, last_position, preview, text_hash)`,
        conversations.flatMap((c) =>
          c.chunks.map((chunk, n) => [
            c.key, n, chunk.first_position, chunk.last_position,
            chunk.text.slice(0, avoidSplitPair(chunk.text, PREVIEW_CHARS)), chunk.text_hash,
          ])
        ),
        `ON CONFLICT (conversation_key, n) DO UPDATE SET
           first_position = excluded.first_position, last_position = excluded.last_position, preview = excluded.preview,
           embedded = embedded AND text_hash = excluded.text_hash, text_hash = excluded.text_hash`
      ),
      // A conversation that grew back uses these IDs again.
      this.db
        .prepare(`DELETE FROM stale_vectors WHERE conversation_key ${KEYS} AND NOT ${beyondEnd}`)
        .bind(keys, sizes),
      // Deleted while this import was running, so it is still on the list to sweep. A record
      // from before v0.5 (upload time 0) stays out also if the conversation was allowed again.
      this.db
        .prepare(
          `DELETE FROM conversations WHERE key ${KEYS} AND (key IN (SELECT key FROM deleted_conversations)
           OR (uploaded_at = 0 AND key IN (SELECT key FROM deleted_with_upload)))`
        )
        .bind(keys),
    ])
  }

  /**
   * Note that another upload has the same content. The newest upload that has it
   * owns the conversation, so that deleting an older one does not delete it.
   *
   * The two times always come from the same file, or the pair could beat a version
   * that is really newer. That file can be another one than the owner.
   *
   * Returns those that are gone, because their upload was deleted since they were found.
   *
   * Throws, and changes nothing, if this upload was deleted while this import was running.
   */
  async touch(conversations: PreparedConversation[], upload: Upload): Promise<PreparedConversation[]> {
    if (conversations.length === 0) return []
    const keys = JSON.stringify(conversations.map((c) => c.key))
    const [, , gone] = await this.db.batch<{ key: string }>([
      this.db.prepare(REFUSE_DELETED_UPLOAD).bind(upload.uploaded_at, upload.id),
      this.db
        .prepare(
          `UPDATE conversations SET
             upload_id = CASE WHEN uploaded_at < ?1 THEN ?2 ELSE upload_id END,
             uploaded_at = CASE WHEN (update_time, uploaded_at) < (same.value ->> 1, ?1) THEN ?1 ELSE uploaded_at END,
             update_time = MAX(update_time, same.value ->> 1)
           FROM json_each(?3) AS same WHERE conversations.key = same.value ->> 0`
        )
        .bind(upload.uploaded_at, upload.id, JSON.stringify(conversations.map((c) => [c.key, c.update_time]))),
      this.db
        .prepare(
          `SELECT value AS key FROM json_each(?)
           WHERE value NOT IN (SELECT key FROM conversations) AND value NOT IN (SELECT key FROM deleted_conversations)`
        )
        .bind(keys),
    ])
    const missing = new Set(gone.results.map((row) => row.key))
    return conversations.filter((c) => missing.has(c.key))
  }

  chunksToEmbed(keys: string[]): Promise<ChunkRef[]> {
    return this.refs(`SELECT conversation_key, n FROM conversation_chunks WHERE embedded = 0 AND conversation_key ${KEYS}`, keys)
  }

  staleVectors(keys: string[]): Promise<ChunkRef[]> {
    return this.refs(`SELECT conversation_key, n FROM stale_vectors WHERE conversation_key ${KEYS}`, keys)
  }

  /** Call once Vectorize has every vector and has been told to delete the stale ones. */
  async markReady(keys: string[]): Promise<void> {
    const json = JSON.stringify(keys)
    await this.db.batch(
      [
        `UPDATE conversation_chunks SET embedded = 1 WHERE embedded = 0 AND conversation_key ${KEYS}`,
        `DELETE FROM stale_vectors WHERE conversation_key ${KEYS}`,
        `UPDATE conversations SET ready = 1 WHERE key ${KEYS}`,
      ].map((sql) => this.db.prepare(sql).bind(json))
    )
  }

  private async refs(sql: string, keys: string[]): Promise<ChunkRef[]> {
    return (await this.db.prepare(sql).bind(JSON.stringify(keys)).all<ChunkRef>()).results
  }

  /** Insert rows of plain values, as many per statement as fit in one bound string. */
  private insertAll(insert: string, rows: unknown[][], onConflict = ''): D1PreparedStatement[] {
    if (rows.length === 0) return []
    const columns = rows[0].map((_, i) => `value ->> ${i}`).join(', ')
    // SQLite needs a WHERE between a SELECT and ON CONFLICT to tell them apart.
    const sql = `${insert} SELECT ${columns} FROM json_each(?) WHERE true ${onConflict}`

    const statements: D1PreparedStatement[] = []
    let group: string[] = []
    let size = 0
    const flush = () => {
      if (group.length > 0) statements.push(this.db.prepare(sql).bind(`[${group.join(',')}]`))
      group = []
      size = 0
    }
    for (const row of rows) {
      const json = JSON.stringify(row)
      if (size + json.length > MAX_JSON_CHARS) flush()
      group.push(json)
      size += json.length + 1
    }
    flush()
    return statements
  }
}

function messageRows({ key, messages }: PreparedConversation): unknown[][] {
  return messages.flatMap((message) => {
    const { text } = message
    const rows: unknown[][] = []
    let start = 0
    do {
      const end = text.length - start > MAX_PART_CHARS ? avoidSplitPair(text, start + MAX_PART_CHARS) : text.length
      rows.push([key, message.position, rows.length, message.id, message.role, text.slice(start, end), message.create_time])
      start = end
    } while (start < text.length)
    return rows
  })
}
