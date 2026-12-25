import type { Context, Next } from 'hono'
import { sha256Hex } from './hash'
import type { Env, AppVariables, ApiKeyRecord, ApiKeyScope } from './types'

export type { ApiKeyRecord, ApiKeyScope }

/**
 * API key authentication middleware.
 *
 * Validates requests against the ADMIN_KEY secret, which is set at deploy time, and
 * against keys stored in KV under the `apikey:{key}` prefix.
 *
 * Key format in KV:
 *   Key:   apikey:{the-api-key}
 *   Value: JSON ApiKeyRecord
 *
 * Keys are checked via:
 *   - `Authorization: Bearer <key>` header
 *   - `X-API-Key: <key>` header
 *
 * Management endpoints (create/revoke) are in routes/auth.ts.
 */

export const KEY_PREFIX = 'apikey:'

/**
 * Scope hierarchy: admin > ingest > memory > read.
 * A scope grants access to its own level and everything below.
 */
const SCOPE_HIERARCHY: Record<ApiKeyScope, number> = {
  admin: 4,
  ingest: 3,
  /** For an agent: reads everything, and saves memories. */
  memory: 2,
  read: 1,
}

/**
 * Check if a given scope satisfies a required scope.
 */
export function scopeSatisfies(
  held: ApiKeyScope,
  required: ApiKeyScope
): boolean {
  return SCOPE_HIERARCHY[held] >= SCOPE_HIERARCHY[required]
}

/**
 * Extract the API key from the request.
 */
function extractApiKey(c: Context<{ Bindings: Env; Variables: AppVariables }>): string | null {
  // Bearer token
  const authHeader = c.req.header('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7).trim()
  }

  // X-API-Key header
  const apiKeyHeader = c.req.header('X-API-Key')
  if (apiKeyHeader) {
    return apiKeyHeader.trim()
  }

  return null
}

/** The name under which the ADMIN_KEY secret appears in telemetry. No other key can have it. */
export const ADMIN_KEY_NAME = 'ADMIN_KEY'
const MIN_ADMIN_KEY = 32
const isTooShort = (key?: string) => !!key && key.trim().length < MIN_ADMIN_KEY

/** The ADMIN_KEY secret of the Worker, or a key in KV. */
async function findKey(apiKey: string, env: Env): Promise<ApiKeyRecord | null> {
  const adminKey = env.ADMIN_KEY?.trim()
  // Comparing hashes tells nothing about the key by how long it takes.
  if (adminKey && !isTooShort(adminKey) && (await sha256Hex(apiKey)) === (await sha256Hex(adminKey))) {
    return { name: ADMIN_KEY_NAME, scope: 'admin', createdAt: '', lastUsedAt: null, revoked: false }
  }
  const raw = await env.KV.get(KEY_PREFIX + apiKey)
  return raw === null ? null : parseRecord(raw)
}

const LAST_USED_EVERY_MS = 60 * 60 * 1000
/** Tells keys apart that had the same name: a name can be used again after its key was revoked. */
export const keyId = async (key: string) => (await sha256Hex(key)).slice(0, 16)
const lastUsedKey = async (key: string) => `keyused:${await sha256Hex(key)}`

/** Not in the key's own record: writing that back could undo a revocation made meanwhile. */
async function rememberUse(key: string, kv: KVNamespace): Promise<void> {
  const entry = await lastUsedKey(key)
  const last = await kv.get(entry)
  if (last && Date.now() - Date.parse(last) < LAST_USED_EVERY_MS) return
  await kv.put(entry, new Date().toISOString())
}

/** Null for a record that is not one, such as JSON that lost its quotes on a command line. */
function parseRecord(raw: string): ApiKeyRecord | null {
  try {
    const record = JSON.parse(raw) as ApiKeyRecord | null
    if (typeof record?.name === 'string' && Object.hasOwn(SCOPE_HIERARCHY, record.scope)) return record
    throw new Error('It needs a name and a scope')
  } catch (err) {
    console.error('An API key record in KV cannot be used:', err instanceof SyntaxError ? 'not valid JSON' : String(err))
    return null
  }
}

/** Every key, also one that was written to KV by hand. `record` is null if it cannot be read: nobody can use that key. */
export async function listApiKeys(kv: KVNamespace): Promise<Array<{ key: string; record: ApiKeyRecord | null }>> {
  const keys: Array<{ key: string; record: ApiKeyRecord | null }> = []
  let cursor: string | undefined
  do {
    const page = await kv.list({ prefix: KEY_PREFIX, cursor })
    const records = await Promise.all(page.keys.map(({ name }) => kv.get(name)))
    records.forEach((raw, i) => {
      if (raw !== null) keys.push({ key: page.keys[i].name.slice(KEY_PREFIX.length), record: parseRecord(raw) })
    })
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return keys
}

/** To the hour. Earlier versions kept it in the record. */
export const lastUsedAt = async (key: string, record: ApiKeyRecord, kv: KVNamespace) =>
  (await kv.get(await lastUsedKey(key))) ?? record.lastUsedAt

/** POST routes that change nothing. They are POST only because of their body. */
const NOTEBOOK_READS = /^\/api\/v2\/workspaces\/[^/]+\/(search|notebooks\/[^/]+\/(search|chat))$/

/**
 * Notebook routes: reading needs `read`, deleting needs `admin`, and anything
 * else, also a route added later, needs `ingest`.
 */
export function requireNotebookAuth() {
  return (c: Context<{ Bindings: Env; Variables: AppVariables }>, next: Next) => {
    const { method, path } = c.req
    const reads = method === 'GET' || method === 'HEAD' || (method === 'POST' && NOTEBOOK_READS.test(path))
    return requireAuth(reads ? 'read' : method === 'DELETE' ? 'admin' : 'ingest')(c, next)
  }
}

/** Reading memories needs `read`, saving one `memory`, and anything else `admin`. */
export function requireMemoryAuth() {
  return (c: Context<{ Bindings: Env; Variables: AppVariables }>, next: Next) => {
    const { method, path } = c.req
    const saves = method === 'POST' && path === '/api/memories'
    return requireAuth(method === 'GET' || method === 'HEAD' ? 'read' : saves ? 'memory' : 'admin')(c, next)
  }
}

/**
 * Middleware factory: require authentication with a minimum scope.
 *
 * Usage:
 *   app.use('/api/uploads/*', requireAuth('ingest'))
 *   app.use('/api/search/*', requireAuth('read'))
 *   app.use('/api/auth/*', requireAuth('admin'))
 */
export function requireAuth(requiredScope: ApiKeyScope) {
  return async (c: Context<{ Bindings: Env; Variables: AppVariables }>, next: Next) => {
    const apiKey = extractApiKey(c)

    if (!apiKey) {
      return c.json(
        { error: 'Authentication required', hint: 'Provide Authorization: Bearer <key> or X-API-Key header' },
        401
      )
    }

    const record = await findKey(apiKey, c.env)
    if (!record) {
      // Said to everyone, because it tells only that the short key does not work.
      const hint = isTooShort(c.env.ADMIN_KEY) ? `ADMIN_KEY is ignored, because it is shorter than ${MIN_ADMIN_KEY} characters` : undefined
      return c.json({ error: 'Invalid API key', hint }, 401)
    }

    if (record.revoked) {
      return c.json({ error: 'API key has been revoked' }, 401)
    }

    // From here on the request log has it, also when the scope is too low
    c.set('authRecord', record)

    if (!scopeSatisfies(record.scope, requiredScope)) {
      return c.json(
        {
          error: 'Insufficient permissions',
          required: requiredScope,
          held: record.scope,
        },
        403
      )
    }

    // After the response, because the request does not depend on it
    c.executionCtx.waitUntil(
      rememberUse(apiKey, c.env.KV).catch((err) => console.error('Could not store when the API key was used:', err))
    )

    // Attach identity to context for downstream use
    c.set('authKey', apiKey)

    await next()
  }
}
