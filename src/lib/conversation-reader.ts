import { conversationKey } from './conversation-store'
import type { ConversationDetail, ConversationMessage, ConversationSummary } from './types'

const PREVIEW_CHARS = 500

/** Reads stored conversations from D1. */
export class ConversationReader {
  constructor(private readonly db: D1Database) {}

  /** Newest first. Throws a RangeError for a cursor that no page returned. */
  async list(limit: number, cursor?: string): Promise<{ conversations: ConversationSummary[]; next_cursor: string | null }> {
    const [, time, key] = cursor === undefined ? [] : (/^(-?[\d.e+-]+)_([0-9a-f]{32})$/.exec(cursor) ?? [])
    if (cursor !== undefined && !Number.isFinite(Number(time ?? NaN))) throw new RangeError('Invalid cursor')
    const { results } = await this.db
      .prepare(
        `SELECT key, id, title, source, create_time, (
           SELECT substr(text, 1, ${PREVIEW_CHARS}) FROM messages
           WHERE conversation_key = key ORDER BY position, part LIMIT 1) AS text
         FROM conversations ${key ? 'WHERE (create_time, key) < (?, ?)' : ''}
         ORDER BY create_time DESC, key DESC LIMIT ?`
      )
      .bind(...(key ? [Number(time), key] : []), limit + 1)
      .all<ConversationSummary & { key: string }>()
    const page = results.slice(0, limit)
    const last = page[page.length - 1]
    return {
      conversations: page.map(({ key: _, ...conversation }) => conversation),
      next_cursor: results.length > limit ? `${last.create_time}_${last.key}` : null,
    }
  }

  async get(id: string): Promise<ConversationDetail | null> {
    const key = await conversationKey(id)
    const conversation = await this.db
      .prepare('SELECT id, title, source, create_time, update_time, upload_id FROM conversations WHERE key = ?')
      .bind(key)
      .first<Omit<ConversationDetail, 'messages'>>()
    if (!conversation) return null
    const { results } = await this.db
      .prepare('SELECT position, id, role, text, create_time FROM messages WHERE conversation_key = ? ORDER BY position, part')
      .bind(key)
      .all<ConversationMessage>()
    const messages: ConversationMessage[] = []
    for (const row of results) {
      const last = messages[messages.length - 1]
      if (last?.position === row.position) last.text += row.text // A message too long for one row
      else messages.push({ ...row })
    }
    return { ...conversation, messages }
  }

  async exists(id: string): Promise<boolean> {
    const row = await this.db.prepare('SELECT 1 FROM conversations WHERE key = ?').bind(await conversationKey(id)).first()
    return row !== null
  }

  async counts(): Promise<{ conversations: number; messages: number }> {
    const row = await this.db
      .prepare('SELECT (SELECT COUNT(*) FROM conversations) AS conversations, (SELECT COUNT(*) FROM messages WHERE part = 0) AS messages')
      .first<{ conversations: number; messages: number }>()
    return row!
  }
}
