import { Hono } from 'hono'
import { embedQuery } from '../lib/conversation-embeddings'
import { ConversationReader } from '../lib/conversation-reader'
import { reindexStore } from '../lib/reindex'
import type { Env } from '../lib/types'

const stats = new Hono<{ Bindings: Env }>()

function reader(env: Env): ConversationReader {
  if (!env.DB) throw new Error('The D1 binding DB is missing')
  return new ConversationReader(env.DB)
}

/**
 * GET /api/stats — How much is stored, and the state of the conversation index.
 */
stats.get('/stats', async (c) => {
  try {
    const [counts, description] = await Promise.all([reader(c.env).counts(), c.env.CONVERSATION_INDEX.describe()])
    return c.json({ ...counts, description })
  } catch (err) {
    console.error('Stats failed:', err)
    return c.json({ error: 'Failed to fetch stats' }, 502)
  }
})

/**
 * GET /api/reindex — Progress of importing the stored uploads again. Until it has
 * finished, search does not cover everything.
 */
stats.get('/reindex', async (c) => {
  const { phase, files, problem } = await reindexStore(c.env).status()
  return c.json({ phase, files, problem })
})

/**
 * GET /api/health — Service health check.
 */
stats.get('/health', async (c) => {
  const probes: Record<string, () => Promise<unknown>> = {
    database: () => reader(c.env).exists('health-check'),
    conversations: () => c.env.CONVERSATION_INDEX.describe(),
    notebooks: () => c.env.VECTORIZE.describe(),
    ai: () => embedQuery('health check', c.env),
  }
  const checks = Object.fromEntries(
    await Promise.all(
      Object.entries(probes).map(async ([name, probe]) => {
        try {
          await probe()
          return [name, 'ok'] as const
        } catch (err) {
          console.error(`Health check "${name}" failed:`, err)
          return [name, 'error'] as const
        }
      })
    )
  )
  const healthy = Object.values(checks).every((status) => status === 'ok')
  return c.json({ status: healthy ? 'healthy' : 'degraded', checks }, healthy ? 200 : 503)
})

export { stats }
