import { Hono } from 'hono'
import type { Env } from '../lib/types'
import { listChunkIds } from '../lib/v2-store'
import { VectorStore } from '../lib/vectorize'

const admin = new Hono<{ Bindings: Env }>()

const REWRITE_PAGE_SIZE = 20

/**
 * POST /api/admin/notebook-vectors/rewrite — make notebook chunks stored before
 * the `notebook_id` metadata index existed searchable again.
 *
 * Handles one page per call. Send the returned `next_cursor` until it is null.
 * Repeating a page is harmless: it writes the same vectors again.
 */
admin.post('/notebook-vectors/rewrite', async (c) => {
  const body: unknown = await c.req.json().catch(() => null)
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body)
  const cursor = isObject ? ((body as { cursor?: unknown }).cursor ?? '') : null
  if (typeof cursor !== 'string') {
    return c.json({ error: 'Send a JSON object. cursor must be a string.' }, 400)
  }

  const ids = await listChunkIds(c.env, cursor, REWRITE_PAGE_SIZE)
  const { rewritten, missing } = await new VectorStore(c.env).rewrite(ids)

  return c.json({
    rewritten,
    missing,
    next_cursor: ids.length === REWRITE_PAGE_SIZE ? ids[ids.length - 1] : null,
  })
})

export { admin }
