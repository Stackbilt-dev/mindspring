import { describe, expect, it, vi } from 'vitest'
import { deployment } from './deployment'
import { ADMIN_KEY, backgroundWork } from './fake-env'

type App = ReturnType<typeof deployment>
const create = async (app: App, name: string, scope = 'read') => app.call('/api/auth/keys', { name, scope }, ADMIN_KEY)
const revoke = (app: App, name: string) => app.call(`/api/auth/keys/${encodeURIComponent(name)}`, undefined, ADMIN_KEY, 'DELETE')
const list = async (app: App) => (await app.call('/api/auth/keys', undefined, ADMIN_KEY)).body.keys as Array<{ name: string | null; revoked: boolean; lastUsedAt: string | null }>
const statusWith = async (app: App, key: string) => (await app.call('/api/conversations', undefined, key)).status

describe('API keys', () => {
  it('stays revoked when a request with it was still running', async () => {
    const app = deployment()
    const { apiKey } = (await create(app, 'laptop')).body
    // The request has read the key, and the key is revoked before the request goes on.
    const { get } = app.env.KV
    app.env.KV.get = (async (key: string) => {
      const value = await get(key)
      if (key === `apikey:${apiKey}`) {
        app.env.KV.get = get
        await revoke(app, 'laptop')
      }
      return value
    }) as typeof get
    await statusWith(app, apiKey)
    await backgroundWork()
    expect(await statusWith(app, apiKey)).toBe(401)
  })

  describe('the ADMIN_KEY secret', () => {
    const secret = 'ms_' + 'a1'.repeat(32)

    it('works from the first deploy on, and creates other keys', async () => {
      const app = deployment()
      app.kv.clear()
      app.env.ADMIN_KEY = secret + '\n' // As a pasted or piped secret can end
      expect((await app.call('/api/auth/keys', { name: 'laptop', scope: 'read' }, secret)).status).toBe(201)
      app.env.ADMIN_KEY = 'another-key-that-is-long-enough-to-be-used'
      expect(await statusWith(app, secret)).toBe(401)
    })

    it('lets nobody in without it: not set, empty, or too short', async () => {
      for (const value of [undefined, '', '  ', 'short', 'x'.repeat(31)]) {
        const app = deployment()
        app.env.ADMIN_KEY = value
        for (const key of ['', ' ', 'undefined', 'ADMIN_KEY', value ?? 'null']) expect(await statusWith(app, key), `${value} / ${key}`).toBe(401)
      }
    })

    it('says that a short one is ignored', async () => {
      const app = deployment()
      app.env.ADMIN_KEY = 'short'
      expect((await app.call('/api/conversations', undefined, 'short')).body.hint).toContain('shorter than 32')
      app.env.ADMIN_KEY = secret
      expect((await app.call('/api/conversations', undefined, 'short')).body.hint).toBeUndefined()
    })

    it('shares its name with no other key', async () => {
      expect((await create(deployment(), 'ADMIN_KEY')).status).toBe(400)
    })
  })

  it('lists and revokes a key that was written by hand', async () => {
    const app = deployment()
    app.kv.set('apikey:ms_by-hand', JSON.stringify({ name: 'bootstrap', scope: 'admin', createdAt: '2025-01-01T00:00:00Z', lastUsedAt: null, revoked: false }))
    expect((await list(app)).map((key) => key.name)).toContain('bootstrap')
    expect(JSON.stringify(await list(app))).not.toContain('ms_by-hand')
    expect(await revoke(app, 'bootstrap')).toEqual({ status: 200, body: { revoked: true, name: 'bootstrap' } })
    expect(await statusWith(app, 'ms_by-hand')).toBe(401)
    expect((await revoke(app, 'no such key')).status).toBe(404)
  })

  it('does not take the name of a key that still works', async () => {
    const app = deployment()
    const { apiKey } = (await create(app, 'laptop')).body
    expect((await create(app, 'laptop')).status).toBe(409)
    expect(await statusWith(app, apiKey)).toBe(200)
    await revoke(app, 'laptop')
    expect((await create(app, 'laptop')).status).toBe(201)
  })

  it('revokes every key with the name, because earlier versions allowed two', async () => {
    const app = deployment()
    for (const key of ['one', 'two']) app.kv.set(`apikey:${key}`, JSON.stringify({ name: 'twice', scope: 'read', createdAt: '', lastUsedAt: null, revoked: false }))
    await revoke(app, 'twice')
    expect([await statusWith(app, 'one'), await statusWith(app, 'two')]).toEqual([401, 401])
  })

  it('shows when a key was last used, and never the key', async () => {
    const app = deployment()
    const { apiKey } = (await create(app, 'laptop')).body
    const lastUsed = async () => (await list(app)).find((key) => key.name === 'laptop')!.lastUsedAt
    expect(await lastUsed()).toBeNull()
    await statusWith(app, apiKey)
    await backgroundWork()
    expect(Date.now() - Date.parse((await lastUsed())!)).toBeLessThan(10_000)
    expect(JSON.stringify(await list(app))).not.toContain(apiKey)
  })

  it('still lists, creates and revokes keys when one record cannot be read', async () => {
    const app = deployment()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { apiKey } = (await create(app, 'laptop')).body
    // The first is what Windows PowerShell 5.1 makes of JSON in quotes.
    const broken = ['{name:bootstrap,scope:admin,revoked:false}', 'null', '"text"', '{"scope":"admin"}', '{"name":"x","scope":"root"}']
    broken.forEach((record, n) => app.kv.set(`apikey:broken-${n}`, record))
    expect((await create(app, 'phone')).status).toBe(201)
    expect((await revoke(app, 'laptop')).status).toBe(200)
    expect(await statusWith(app, apiKey)).toBe(401)
    const keys = await list(app)
    expect(keys.filter((key) => key.name === null)).toHaveLength(broken.length)
    expect(keys.map((key) => key.name)).toEqual(expect.arrayContaining(['laptop', 'phone', 'admin']))
    for (const n of broken.keys()) expect(await statusWith(app, `broken-${n}`), broken[n]).toBe(401)
    expect(log).toHaveBeenCalled()
    expect(JSON.stringify([log.mock.calls, keys])).not.toContain('broken-')
    log.mockRestore()
  })

  it('keeps the time of use apart for a new key with the name of a revoked one, however long', async () => {
    const app = deployment()
    const name = 'é'.repeat(400) // KV keys have at most 512 bytes
    const { get } = app.env.KV
    app.env.KV.get = (async (key: string) => {
      if (new TextEncoder().encode(key).length > 512) throw new Error('KV GET failed: 414')
      return get(key)
    }) as typeof get
    const first = (await create(app, name)).body.apiKey
    await statusWith(app, first)
    await backgroundWork()
    await revoke(app, name)
    await create(app, name)
    const [old, fresh] = (await list(app)).filter((key) => key.name === name).sort((a, b) => Number(b.revoked) - Number(a.revoked))
    expect(old.lastUsedAt).not.toBeNull()
    expect(fresh.lastUsedAt).toBeNull()
  })

  it('answers, and logs the reason, when that cannot be stored', async () => {
    const app = deployment()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { put } = app.env.KV
    app.env.KV.put = (async (key: string, ...rest: [string]) => {
      if (key.startsWith('keyused:')) throw new Error('KV PUT failed: daily limit')
      return put(key, ...rest)
    }) as typeof put
    expect(await statusWith(app, ADMIN_KEY)).toBe(200)
    await backgroundWork()
    expect(log.mock.calls.flat().join(' ')).toContain('daily limit')
    log.mockRestore()
  })

  it('does not write to KV for every request to remember that', async () => {
    const app = deployment()
    const { apiKey } = (await create(app, 'laptop')).body
    await backgroundWork() // Of the admin key that created it
    let writes = 0
    const { put } = app.env.KV
    app.env.KV.put = (async (key: string, ...rest: [string]) => {
      if (/^(apikey|keyused):/.test(key)) writes++
      return put(key, ...rest)
    }) as typeof put
    for (let n = 0; n < 5; n++) {
      await statusWith(app, apiKey)
      await backgroundWork()
    }
    expect(writes).toBe(1)
  })
})
