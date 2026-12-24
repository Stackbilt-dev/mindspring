import { Hono, type HonoRequest } from 'hono'
import { deleteEverything, deletionStatus, forgetDeleted } from '../lib/deletion'
import { readOldRecords } from '../lib/old-records'
import { reindexStatus, reindexStore, startReindex } from '../lib/reindex'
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
  const cursor = await readCursor(c.req)
  if (cursor === null) return c.json({ error: CURSOR_ERROR }, 400)

  const ids = await listChunkIds(c.env, cursor, REWRITE_PAGE_SIZE)
  const { rewritten, missing } = await new VectorStore(c.env).rewrite(ids)

  return c.json({
    rewritten,
    missing,
    next_cursor: ids.length === REWRITE_PAGE_SIZE ? ids[ids.length - 1] : null,
  })
})

/**
 * POST /api/admin/reindex — import every stored upload again, or continue if
 * that has not finished. Repeating the call is harmless.
 */
admin.post('/reindex', async (c) => {
  await startReindex(c.env)
  return c.json(await fullStatus(c.env), 202)
})

/** GET /api/admin/reindex — how far it is, and which files are incomplete. */
admin.get('/reindex', async (c) => c.json(await fullStatus(c.env)))

/**
 * POST /api/admin/reindex/cleanup — delete the vectors from before v0.5 of
 * conversations that the new index has. The old text stays in KV.
 *
 * Handles one page per call. Send the returned `next_cursor` until it is null.
 */
admin.post('/reindex/cleanup', async (c) => {
  const cursor = await readCursor(c.req)
  if (cursor === null) return c.json({ error: CURSOR_ERROR }, 400)
  const store = reindexStore(c.env)
  if ((await store.status()).phase !== 'finished') {
    return c.json({ error: 'The reindex has not finished. Start it, or wait for it, before cleaning up.' }, 409)
  }

  const page = await readOldRecords(c.env, c.env.DB!, store, cursor || null)
  const ids = page.records.filter((r) => r.replaced).map((r) => r.record.id)
  if (ids.length > 0) await c.env.VECTORIZE.deleteByIds(ids)
  return c.json({ deleted: ids.length, kept: page.records.length - ids.length, next_cursor: page.cursor })
})

const CONFIRMATION = 'delete everything'

/**
 * POST /api/admin/delete-everything — delete every conversation and upload, and
 * forget which ones were deleted before. Notebooks, the files they use and API
 * keys stay.
 */
admin.post('/delete-everything', async (c) => {
  const body = await c.req.json<{ confirm?: unknown } | null>().catch(() => null)
  if (body?.confirm !== CONFIRMATION) {
    return c.json({ error: `This cannot be undone. To go on, send {"confirm": "${CONFIRMATION}"}.` }, 400)
  }
  const { conversations, kept } = await deleteEverything(c.env)
  const note = 'Notebooks and the files they use were kept. A notebook can contain text from your conversations.'
  return c.json({ status: 'deleting', conversations, kept, note }, 202)
})

/** GET /api/admin/deletions — what is left to delete. */
admin.get('/deletions', async (c) => c.json(await deletionStatus(c.env)))

/**
 * POST /api/admin/deletions/forget — let deleted conversations be imported again.
 * This restores nothing by itself: the next import of a file that has them does.
 */
admin.post('/deletions/forget', async (c) => {
  const body = await c.req.json<{ id?: unknown; all?: unknown } | null>().catch(() => null)
  const id = typeof body?.id === 'string' && body.id ? body.id : null
  if ((id !== null) === (body?.all === true) || (id === null && body?.id !== undefined)) {
    return c.json({ error: 'Send {"id": "<conversation ID>"}, or {"all": true} for every deleted conversation.' }, 400)
  }
  const forgotten = await forgetDeleted(id, c.env)
  if (forgotten === null) {
    return c.json({ error: 'An upload is still being deleted. Wait until GET /api/admin/deletions says that it has finished.' }, 409)
  }
  if (id !== null && forgotten === 0) return c.json({ error: 'This conversation is not on the list of deleted ones.' }, 404)
  const how = 'Upload an export that has them again. If the file is still stored, POST /api/admin/reindex imports it again, once no earlier run of it is unfinished.'
  const all = ' This includes conversations that you deleted on purpose: any import of a file that has them brings them back. Delete those again afterwards.'
  return c.json({ forgotten, note: id === null ? how + all : how })
})

const CURSOR_ERROR = 'Send a JSON object. cursor must be a string.'

/** The cursor in the body, '' for the first page, or null if the body is invalid. */
async function readCursor(req: HonoRequest): Promise<string | null> {
  const body: unknown = await req.json().catch(() => null)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const cursor = (body as { cursor?: unknown }).cursor ?? ''
  return typeof cursor === 'string' ? cursor : null
}

async function fullStatus(env: Env) {
  const [status, details] = await Promise.all([reindexStatus(env), reindexStore(env).details()])
  return { ...status, ...details }
}

export { admin }
