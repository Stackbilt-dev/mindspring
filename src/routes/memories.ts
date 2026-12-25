import { Hono } from 'hono'
import type { Context } from 'hono'
import { keyId } from '../lib/auth'
import { MemoryInputError, parseMemory, parseNamespace } from '../lib/memory-input'
import { parseMemorySearch, searchAll } from '../lib/memory-search'
import { MemoryStore } from '../lib/memory-store'
import type { AppVariables, Env } from '../lib/types'

/** What agents save. index.ts sets the scopes: reading `read`, saving `memory`, deleting `admin`. */
type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>

const memories = new Hono<{ Bindings: Env; Variables: AppVariables }>()

memories.onError((err, c) => {
  if (err instanceof MemoryInputError) return c.json({ error: err.message, code: err.code }, 400)
  throw err
})

function store(c: AppContext): MemoryStore {
  if (!c.env.DB) throw new Error('The D1 binding DB is required for memories')
  return new MemoryStore(c.env.DB)
}

const NOT_FOUND = { error: 'No memory has this ref.', code: 'not_found' }

/** POST / — Save a memory. With a `key`, it replaces the entry that has it. */
memories.post('/', async (c) => {
  const body = await c.req.json<unknown>().catch(() => {
    throw new MemoryInputError('The body is not valid JSON.')
  })
  const key = c.get('authKey')
  const saved = await store(c).save(parseMemory(body, key), { name: c.get('authRecord').name, id: await keyId(key) }, 'api')
  return c.json({ ok: true, ...saved, searchable: { keyword: true, meaning: false } }, saved.status === 'created' ? 201 : 200)
})

const FILTERS = ['namespace', 'written_by', 'since', 'retired', 'cursor', 'limit']
const DATE = /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/

/** In seconds since 1970. `Date.parse` alone finds a date in "session 12", and makes 30 February one in March. */
function parseDate(value: string): number {
  const day = DATE.exec(value)?.[1]
  const midnight = Date.parse(`${day}T00:00:00Z`)
  const time = Date.parse(value)
  if (Number.isNaN(midnight) || Number.isNaN(time) || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new MemoryInputError('`since` has to be a date, such as 2026-12-24 or 2026-12-24T10:00:00Z. In a URL, write + as %2B.')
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

/** GET /search — Memories, conversations and notebooks in one list. Without `q`, the newest memories. */
memories.get('/search', async (c) => {
  refuseUnknown(c.req.queries(), ['q', 'namespace', 'in', 'limit'])
  const { q, limit, namespace, in: stores } = c.req.query()
  const search = parseMemorySearch({
    query: q,
    namespace,
    limit: limit === undefined ? undefined : /^\d+$/.test(limit) ? Number(limit) : NaN,
    in: stores?.split(','),
  })
  return c.json(await searchAll(search, c.env, new URL(c.req.url).origin))
})

/** GET /:ref — One memory in full, also a retired one. */
memories.get('/:ref', async (c) => {
  const memory = await store(c).get(c.req.param('ref'))
  return memory ? c.json({ ok: true, memory }) : c.json(NOT_FOUND, 404)
})

/** DELETE /:ref — Delete one version for good, at once. There is no undo. */
memories.delete('/:ref', async (c) => {
  const deleted = await store(c).deleteForGood(c.req.param('ref'))
  return deleted ? c.json({ ok: true, status: 'deleted', ...deleted }) : c.json(NOT_FOUND, 404)
})

export { memories }
