import { Hono } from 'hono'
import type { Env } from '../lib/types'
import { ADMIN_KEY_NAME, KEY_PREFIX, keyId, lastUsedAt, listApiKeys, requireAuth, type ApiKeyRecord, type ApiKeyScope } from '../lib/auth'

/**
 * Auth management routes — admin-only.
 *
 * POST /api/auth/keys          — Create a new API key
 * GET  /api/auth/keys          — List all keys (names + scopes, not raw keys)
 * DELETE /api/auth/keys/:name  — Revoke a key
 *
 * The first admin key is the ADMIN_KEY secret of the Worker. It is not in this list,
 * and is changed with `wrangler secret put ADMIN_KEY`.
 */

const GENERATED_KEY = /^ms_[0-9a-f]{64}$/

const auth = new Hono<{ Bindings: Env }>()

// All auth management routes require admin scope
auth.use('/*', requireAuth('admin'))

/**
 * POST /api/auth/keys — Create a new API key.
 */
auth.post('/keys', async (c) => {
  const body = await c.req.json<{ name: string; scope: ApiKeyScope }>()
  const { name, scope } = body

  if (!name || typeof name !== 'string') {
    return c.json({ error: 'name is required' }, 400)
  }

  const validScopes: ApiKeyScope[] = ['admin', 'ingest', 'memory', 'read']
  if (!validScopes.includes(scope)) {
    return c.json({ error: `scope must be one of: ${validScopes.join(', ')}` }, 400)
  }

  // Keys are revoked by name, so two that work cannot share one.
  if (name === ADMIN_KEY_NAME) return c.json({ error: `${ADMIN_KEY_NAME} is the name of the key set at deploy time` }, 400)
  if ((await listApiKeys(c.env.KV)).some(({ record }) => record?.name === name && !record.revoked)) {
    return c.json({ error: 'A key with this name exists. Revoke it first, or choose another name.' }, 409)
  }

  // Generate a secure random key
  const keyBytes = new Uint8Array(32)
  crypto.getRandomValues(keyBytes)
  const apiKey = `ms_${bytesToHex(keyBytes)}`

  const record: ApiKeyRecord = {
    name,
    scope,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revoked: false,
  }

  await c.env.KV.put(KEY_PREFIX + apiKey, JSON.stringify(record))

  return c.json(
    {
      apiKey,
      name,
      scope,
      createdAt: record.createdAt,
      warning: 'Store this key securely — it cannot be retrieved after this response.',
    },
    201
  )
})

/**
 * GET /api/auth/keys — List all keys (metadata only, not raw keys).
 */
auth.get('/keys', async (c) => {
  const keys = await Promise.all(
    (await listApiKeys(c.env.KV)).map(async ({ key, record }) => {
      // Enough to recognize a generated key. One that was made up by hand can be this short itself.
      const keyPrefix = GENERATED_KEY.test(key) ? key.slice(0, 10) + '...' : '...'
      if (!record) return { name: null, keyPrefix, error: 'This record in KV is not valid, so the key does not work' }
      const { name, scope, createdAt, revoked } = record
      return { id: await keyId(key), name, scope, createdAt, lastUsedAt: await lastUsedAt(key, record, c.env.KV), revoked, keyPrefix }
    })
  )
  return c.json({ keys })
})

/**
 * DELETE /api/auth/keys/:name — Revoke a key by name.
 */
auth.delete('/keys/:name', async (c) => {
  const name = c.req.param('name')

  // Earlier versions allowed several with the same name.
  const keys = (await listApiKeys(c.env.KV)).flatMap(({ key, record }) => (record?.name === name ? [{ key, record }] : []))
  if (keys.length === 0) return c.json({ error: 'Key not found' }, 404)

  // Mark as revoked instead of deleting, so that the list still shows it
  for (const { key, record } of keys) {
    if (!record.revoked) await c.env.KV.put(KEY_PREFIX + key, JSON.stringify({ ...record, revoked: true }))
  }
  return c.json({ revoked: true, name })
})

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export { auth }
