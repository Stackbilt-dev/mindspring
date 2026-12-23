import type { Context, Next } from 'hono'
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
 * Scope hierarchy: admin > ingest > read.
 * A scope grants access to its own level and everything below.
 */
const SCOPE_HIERARCHY: Record<ApiKeyScope, number> = {
  admin: 3,
  ingest: 2,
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
  if (adminKey && !isTooShort(adminKey) && (await sha256(apiKey)) === (await sha256(adminKey))) {
    return { name: ADMIN_KEY_NAME, scope: 'admin', createdAt: '', lastUsedAt: null, revoked: false }
  }
  const raw = await env.KV.get(KEY_PREFIX + apiKey)
  return raw ? (JSON.parse(raw) as ApiKeyRecord) : null
}

async function sha256(text: string): Promise<string> {
  return String(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
}

const LAST_USED_EVERY_MS = 60 * 60 * 1000
const lastUsedKey = (name: string) => `keyused:${name}`

/** Not in the key's own record: writing that back could undo a revocation made meanwhile. */
async function rememberUse(name: string, kv: KVNamespace): Promise<void> {
  const last = await kv.get(lastUsedKey(name))
  if (last && Date.now() - Date.parse(last) < LAST_USED_EVERY_MS) return
  await kv.put(lastUsedKey(name), new Date().toISOString())
}

/** Every key, also one that was written to KV by hand. */
export async function listApiKeys(kv: KVNamespace): Promise<Array<{ key: string; record: ApiKeyRecord }>> {
  const keys: Array<{ key: string; record: ApiKeyRecord }> = []
  let cursor: string | undefined
  do {
    const page = await kv.list({ prefix: KEY_PREFIX, cursor })
    for (const { name } of page.keys) {
      const raw = await kv.get(name)
      if (raw) keys.push({ key: name.slice(KEY_PREFIX.length), record: JSON.parse(raw) as ApiKeyRecord })
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return keys
}

/** To the hour. Earlier versions kept it in the record. */
export const lastUsedAt = async (record: ApiKeyRecord, kv: KVNamespace) => (await kv.get(lastUsedKey(record.name))) ?? record.lastUsedAt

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
      rememberUse(record.name, c.env.KV).catch((err) => console.error('Could not store when the API key was used:', err))
    )

    // Attach identity to context for downstream use
    c.set('authKey', apiKey)
    c.set('authRecord', record)

    await next()
  }
}
