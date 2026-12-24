import { Hono } from 'hono'
import type { Context } from 'hono'
import { ConversationReader } from '../lib/conversation-reader'
import { similarConversations } from '../lib/conversation-search'
import { requireAuth } from '../lib/auth'
import { deleteConversation } from '../lib/deletion'
import { conversationText } from '../lib/extract'
import { toResult } from '../lib/search-result'
import type { AppVariables, Env } from '../lib/types'

type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>

const conversations = new Hono<{ Bindings: Env; Variables: AppVariables }>()

function reader(c: AppContext): ConversationReader {
  if (!c.env.DB) throw new Error('The D1 binding DB is required to read conversations')
  return new ConversationReader(c.env.DB)
}

/**
 * GET / — Browse all conversations, newest first (paginated).
 */
conversations.get('/', async (c) => {
  const limit = Math.min(parseInt(c.req.query('limit') ?? '20'), 100)
  try {
    return c.json(await reader(c).list(limit, c.req.query('cursor') || undefined))
  } catch (err) {
    if (err instanceof RangeError) return c.json({ error: 'Invalid cursor' }, 400)
    throw err
  }
})

/**
 * GET /:id — Fetch a single conversation by ID, as messages and as one text.
 */
conversations.get('/:id', async (c) => {
  const conversation = await reader(c).get(c.req.param('id'))
  if (!conversation) return c.json({ error: 'Conversation not found' }, 404)
  return c.json({ ...conversation, text: conversationText(conversation) })
})

/**
 * GET /:id/similar — Find similar conversations.
 */
conversations.get('/:id/similar', async (c) => {
  const id = c.req.param('id')
  const limit = Math.min(parseInt(c.req.query('limit') ?? '5'), 20)
  if (!(await reader(c).exists(id))) return c.json({ error: 'Conversation not found' }, 404)

  const { results, incomplete } = await similarConversations(id, limit, c.env)
  return c.json({ results: results.map((hit) => toResult(hit, c.req.url)), incomplete })
})

/**
 * DELETE /:id — Delete a conversation. It stays deleted when an export contains it
 * again. Repeating the call is harmless, and finishes a deletion that failed halfway.
 */
conversations.delete('/:id', requireAuth('admin'), async (c) => {
  const id = c.req.param('id')!
  const deleted = await deleteConversation(id, c.env)
  if (!deleted) return c.json({ error: 'Conversation not found' }, 404)
  const { upload, notebooks } = deleted
  const note = upload
    ? `The uploaded file "${upload.file_name}" still contains this conversation. To delete the file and every conversation last imported from it, send DELETE /api/uploads/${upload.upload_id}. Other uploads may contain it too.`
    : 'An uploaded file may still contain this conversation.'
  return c.json({ status: 'deleting', id, still_in: { upload, notebooks }, note }, 202)
})

export { conversations }
