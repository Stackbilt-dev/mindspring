import { Hono } from 'hono'
import { searchConversations } from '../lib/conversation-search'
import { DEFAULT_THRESHOLD, toResult } from '../lib/search-result'
import type { Env } from '../lib/types'

const search = new Hono<{ Bindings: Env }>()

/** Most conversations one search returns. */
const MAX_LIMIT = 50

/**
 * GET /search — Search conversations by meaning and by keyword.
 */
search.get('/', async (c) => {
  const query = c.req.query('q')
  if (!query) {
    return c.json({ error: 'Query parameter "q" is required' }, 400)
  }

  const limit = Math.min(parseInt(c.req.query('limit') ?? '10'), MAX_LIMIT)
  const threshold = parseFloat(c.req.query('threshold') ?? String(DEFAULT_THRESHOLD))
  const { results, incomplete } = await searchConversations(query, limit, threshold, c.env)

  return c.json({ query, count: results.length, results: results.map((hit) => toResult(hit, c.req.url)), incomplete })
})

export { search }
