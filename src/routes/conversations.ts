import { Hono } from 'hono'
import type { Context } from 'hono'
import { ConversationReader } from '../lib/conversation-reader'
import { similarConversations } from '../lib/conversation-search'
import { conversationText } from '../lib/extract'
import { toResult } from '../lib/search-result'
import type { Env } from '../lib/types'

type AppContext = Context<{ Bindings: Env }>

const conversations = new Hono<{ Bindings: Env }>()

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

export { conversations }
