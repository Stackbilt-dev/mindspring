import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../../index'
import { deployment } from './deployment'
import { ADMIN_KEY, INGEST_KEY, READ_KEY, fakeContext } from './fake-env'

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))
afterEach(() => void vi.restoreAllMocks())

type App = ReturnType<typeof deployment>
const logged = (app: App) => [...app.kv].filter(([key]) => key.startsWith('flowlog:')).map(([, value]) => JSON.parse(value))
/** One path for each group of routes, and one that does not exist. */
const PATHS = ['search?q=x', 'conversations', 'conversations/a', 'chat', 'uploads/simple', 'uploads/u1/status', 'auth/keys', 'admin/deletions', 'telemetry', 'stats', 'health', 'reindex', 'v2/workspaces/w/notebooks', 'nothing']
const send = async (app: App, path: string, method: string, headers: Record<string, string>) => {
  const res = await worker.fetch(new Request(`https://example.test/api/${path}`, { method, headers }), app.env, fakeContext)
  await res.text()
  return res
}

describe('the request log', () => {
  it('stores nothing for somebody without a working key', async () => {
    const app = deployment()
    const { body } = await app.call('/api/auth/keys', { name: 'old', scope: 'admin' }, ADMIN_KEY)
    await app.call('/api/auth/keys/old', {}, ADMIN_KEY, 'DELETE')
    const before = [...app.kv]
    const attempts: Record<string, string>[] = [{}, { 'X-API-Key': 'wrong' }, { Authorization: 'Bearer ms_wrong' }, { Authorization: 'Basic x' }, { 'X-API-Key': body.apiKey }]
    for (const path of PATHS) {
      for (const method of ['GET', 'POST', 'DELETE', 'OPTIONS']) {
        for (const headers of attempts) {
          const { status } = await send(app, path, method, headers)
          expect([204, 401, 404], `${method} ${path}`).toContain(status)
        }
      }
    }
    expect([...app.kv]).toEqual(before)
  })

  it('has every request with a working key, also when it is refused or fails', async () => {
    const app = deployment()
    await app.call('/api/stats', undefined, READ_KEY)
    expect((await app.call('/api/conversations/a', {}, INGEST_KEY, 'DELETE')).status).toBe(403)
    app.env.DB!.prepare = () => { throw new Error('D1 is down') }
    expect((await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).status).toBe(500)
    expect(logged(app).map(({ method, path, status, authKeyName }) => [method, path, status, typeof authKeyName])).toEqual([
      ['GET', '/api/stats', 200, 'string'],
      ['DELETE', '/api/conversations/a', 403, 'string'],
      ['GET', '/api/admin/deletions', 500, 'string'],
    ])
  })
})
