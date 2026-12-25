import { Hono } from 'hono'
import type { Context } from 'hono'
import { keyId, listApiKeys } from '../lib/auth'
import { MemoryInputError, parseMemory, parseNamespace } from '../lib/memory-input'
import { MemoryStore } from '../lib/memory-store'
import { hasMemories, restoreMemory, undoStep } from '../lib/memory-undo'
import type { AppVariables, Env } from '../lib/types'

/** What agents save. index.ts sets the scopes: reading `read`, saving `memory`, deleting and undoing `admin`. */
type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>

const memories = new Hono<{ Bindings: Env; Variables: AppVariables }>()

memories.onError((err, c) => {
  if (err instanceof MemoryInputError) return c.json({ error: err.message, code: err.code }, 400)
  throw err
})

function database(c: AppContext): D1Database {
  if (!c.env.DB) throw new Error('The D1 binding DB is required for memories')
  return c.env.DB
}
const store = (c: AppContext) => new MemoryStore(database(c))
const writer = async (c: AppContext) => ({ name: c.get('authRecord').name, id: await keyId(c.get('authKey')) })
const readBody = (c: AppContext) =>
  c.req.json<unknown>().catch(() => {
    throw new MemoryInputError('The body is not valid JSON.')
  })

const NOT_FOUND = { error: 'No memory has this ref.', code: 'not_found' }

/** POST / — Save a memory. With a `key`, it replaces the entry that has it. */
memories.post('/', async (c) => {
  const saved = await store(c).save(parseMemory(await readBody(c), c.get('authKey')), await writer(c), 'api')
  return c.json({ ok: true, ...saved }, saved.status === 'created' ? 201 : 200)
})

const FILTERS = ['namespace', 'written_by', 'since', 'retired', 'cursor', 'limit']
const DATE = /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/

/** In seconds since 1970. `Date.parse` alone finds a date in "session 12", and makes 30 February one in March. */
function parseDate(value: string, name = 'since'): number {
  const day = DATE.exec(value)?.[1]
  const midnight = Date.parse(`${day}T00:00:00Z`)
  const time = Date.parse(value)
  if (Number.isNaN(midnight) || Number.isNaN(time) || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new MemoryInputError(`\`${name}\` has to be a date, such as 2026-12-24 or 2026-12-24T10:00:00Z. In a URL, write + as %2B.`)
  }
  return time / 1000
}

/** A misspelled or repeated filter would otherwise return entries that were not asked for. */
function refuseUnknown(query: Record<string, string[]>, known: string[]): void {
  const repeated = Object.keys(query).find((name) => query[name].length > 1)
  if (repeated !== undefined) throw new MemoryInputError(`\`${repeated.slice(0, 50)}\` is there more than once.`)
  const unknown = Object.keys(query).find((name) => !known.includes(name))
  if (unknown !== undefined) throw new MemoryInputError(`There is no parameter \`${unknown.slice(0, 50)}\`. The parameters are: ${known.join(', ')}.`)
}

/** GET / — The newest memories, or with `retired=true` what was replaced or deleted. */
memories.get('/', async (c) => {
  refuseUnknown(c.req.queries(), FILTERS)
  const { namespace, written_by, since, retired, cursor, limit = '20' } = c.req.query()
  if (!/^[1-9]\d{0,8}$/.test(limit)) throw new MemoryInputError('`limit` has to be a positive integer.')
  const [, written_at, rowid] = /^(\d{1,12}(?:\.\d{1,12})?)_(\d{1,15})$/.exec(cursor ?? '') ?? []
  if (cursor !== undefined && !rowid) throw new MemoryInputError('Use `next_cursor` of the page before as `cursor`.')
  if (retired !== undefined && retired !== 'true' && retired !== 'false') throw new MemoryInputError('`retired` has to be true or false.')
  const page = await store(c).list({
    namespace: namespace === undefined ? undefined : parseNamespace(namespace),
    written_by,
    since: since === undefined ? undefined : parseDate(since),
    retired: retired === 'true',
    limit: Math.min(Number(limit), 100),
    before: cursor === undefined ? undefined : { written_at: Number(written_at), rowid: Number(rowid) },
  })
  return c.json({ ok: true, count: page.results.length, ...page })
})

/** GET /:ref — One memory in full, also a retired one. */
memories.get('/:ref', async (c) => {
  const memory = await store(c).get(c.req.param('ref'))
  return memory ? c.json({ ok: true, memory }) : c.json(NOT_FOUND, 404)
})

const MAX_KEYS = 20
const UNDO_FIELDS = ['key_ids', 'since', 'until', 'cursor', 'limit']

/**
 * POST /undo — Undo what some API keys did since a time, one step for each call.
 * Repeat with `next_cursor` until `done`.
 */
memories.post('/undo', async (c) => {
  const body = await readBody(c)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new MemoryInputError('The body has to be a JSON object.')
  refuseUnknown(Object.fromEntries(Object.keys(body).map((name) => [name, []])), UNDO_FIELDS)
  const { key_ids, since, until, cursor, limit = 100 } = body as Record<string, unknown>
  if (!Array.isArray(key_ids) || key_ids.length < 1 || key_ids.length > MAX_KEYS || key_ids.some((id) => typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id))) {
    throw new MemoryInputError(`\`key_ids\` has to be a list of 1 to ${MAX_KEYS} \`id\`s from GET /api/auth/keys. A name is not an \`id\`.`)
  }
  if (typeof since !== 'string') throw new MemoryInputError('`since` is required: what the keys did before that stays.')
  if (until !== undefined && typeof until !== 'string') throw new MemoryInputError('`until` has to be a date.')
  // In a fixed order, because the cursor counts them.
  const keyIds = [...new Set(key_ids as string[])].sort()
  const [, index = '0', rowid = '0'] = /^(\d{1,2})_(\d{1,15})$/.exec(typeof cursor === 'string' ? cursor : '') ?? []
  if (cursor !== undefined && (typeof cursor !== 'string' || !/^\d{1,2}_\d{1,15}$/.test(cursor) || Number(index) >= keyIds.length)) throw new MemoryInputError('Use `next_cursor` of the step before as `cursor`.')
  if (!Number.isInteger(limit) || (limit as number) < 1) throw new MemoryInputError('`limit` has to be a positive integer.')
  const time = { since: parseDate(since), until: until === undefined ? Number.MAX_SAFE_INTEGER : parseDate(until, 'until') }
  if (time.until < time.since) throw new MemoryInputError('`until` is before `since`.')

  const db = database(c)
  // A mistyped id would look like a key that did nothing. A key that is gone from KV can still have written.
  const known = cursor === undefined ? new Set(await Promise.all((await listApiKeys(c.env.KV)).map(({ key }) => keyId(key)))) : new Set(keyIds)
  for (const id of keyIds) {
    if (!known.has(id) && !(await hasMemories(db, id))) return c.json({ error: `There is no key with the id ${id}.`, code: 'not_found' }, 404)
  }
  return c.json({ ok: true, ...(await undoStep(db, { keyIds, ...time, after: { key: Number(index), rowid: Number(rowid) }, limit: Math.min(limit as number, 200) }, await writer(c))) })
})

/** POST /:ref/restore — Bring back a version that was replaced or deleted. */
memories.post('/:ref/restore', async (c) => {
  const restored = await restoreMemory(database(c), c.req.param('ref'), await writer(c))
  return restored ? c.json({ ok: true, ...restored }) : c.json(NOT_FOUND, 404)
})

/** DELETE /:ref — Delete one version for good, at once. There is no undo. */
memories.delete('/:ref', async (c) => {
  const deleted = await store(c).deleteForGood(c.req.param('ref'))
  return deleted ? c.json({ ok: true, status: 'deleted', ...deleted }) : c.json(NOT_FOUND, 404)
})

export { memories }
