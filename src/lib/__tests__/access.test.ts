import { describe, expect, it } from 'vitest'
import index from '../../index.ts?raw'
import { deployment } from './deployment'
import { ADMIN_KEY, INGEST_KEY, MEMORY_KEY, READ_KEY } from './fake-env'

const LEVELS = ['read', 'memory', 'ingest', 'admin']
const KEYS: Record<string, string> = { read: READ_KEY, memory: MEMORY_KEY, ingest: INGEST_KEY, admin: ADMIN_KEY }

const files = (import.meta as unknown as { glob(pattern: string, options: object): unknown }).glob('../../routes/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

/** Every route in the source, for example "POST /api/uploads/:id/part". */
const routes = Object.entries(files).flatMap(([file, source]) => {
  const router = index.match(new RegExp(`import \\{ (\\w+) \\} from './routes/${file.match(/([\w-]+)\.ts$/)![1]}'`))![1]
  const mount = index.match(new RegExp(`app\\.route\\('([^']+)', ${router}\\)`))![1]
  return [...source.matchAll(/^\w+\.(get|post|put|patch|delete|all|on)\(\s*'([^']*)'/gm)].map(
    ([, method, path]) => `${method.toUpperCase()} ${(mount + path).replace(/\/$/, '')}`
  )
})

const V2 = '/api/v2/workspaces/:workspaceId'
/** The routes that are not a GET, and the lowest scope that may use them. */
const WRITES: Record<string, string> = {
  'POST /api/auth/keys': 'admin',
  'DELETE /api/auth/keys/:name': 'admin',
  'POST /api/admin/notebook-vectors/rewrite': 'admin',
  'POST /api/admin/reindex': 'admin',
  'POST /api/admin/reindex/cleanup': 'admin',
  'POST /api/admin/delete-everything': 'admin',
  'POST /api/admin/deletions/forget': 'admin',
  'DELETE /api/conversations/:id': 'admin',
  'DELETE /api/uploads/:id': 'admin',
  'DELETE /api/memories/:ref': 'admin',
  'POST /api/memories': 'memory',
  'POST /api/memories/undo': 'admin',
  'POST /api/memories/:ref/restore': 'admin',
  'POST /api/uploads': 'ingest',
  'POST /api/uploads/simple': 'ingest',
  'POST /api/uploads/:id/part': 'ingest',
  'POST /api/uploads/:id/complete': 'ingest',
  [`POST ${V2}/notebooks`]: 'ingest',
  [`PATCH ${V2}/notebooks/:notebookId`]: 'ingest',
  [`DELETE ${V2}/notebooks/:notebookId`]: 'admin',
  [`POST ${V2}/notebooks/:notebookId/sources`]: 'ingest',
  [`POST ${V2}/notebooks/:notebookId/artifacts`]: 'ingest',
  // These only read. They are POST because of their body.
  'POST /api/chat': 'read',
  [`POST ${V2}/search`]: 'read',
  [`POST ${V2}/notebooks/:notebookId/search`]: 'read',
  [`POST ${V2}/notebooks/:notebookId/chat`]: 'read',
}
/** GET routes that a read key may not use. */
const PRIVATE = /^GET \/api\/(auth|admin|telemetry)/
const scopeOf = (route: string) =>
  WRITES[route] ?? (PRIVATE.test(route) ? 'admin' : route.startsWith('GET /api/uploads') ? 'ingest' : 'read')

function start() {
  const app = deployment()
  app.all(`INSERT INTO notebooks (id, workspace_id, title, type, instructions, created_at, updated_at) VALUES ('nb', 'ws', 'Mine', 'research', '', '', '')`)
  const title = () => app.all('SELECT title, deleted_at FROM notebooks')
  const send = async (method: string, path: string, key: string, body: unknown = {}) =>
    (await app.call(path, method === 'GET' || method === 'HEAD' ? undefined : body, key, method)).status
  return { ...app, send, title }
}

describe('scopes', () => {
  it('knows every route that is not a GET', () => {
    expect(routes.length).toBeGreaterThan(30)
    expect(routes.filter((route) => !route.startsWith('GET ')).sort()).toEqual(Object.keys(WRITES).sort())
  })

  it.each(routes.map((route) => [route, scopeOf(route)]))('%s needs %s', async (route, needed) => {
    const [method, path] = route.split(' ')
    const { send } = start()
    const url = path.replace(':workspaceId', 'ws').replace(/:\w+/g, 'x')
    expect(await send(method, url, 'no-such-key')).toBe(401)
    for (const held of LEVELS) {
      const allowed = LEVELS.indexOf(held) >= LEVELS.indexOf(needed)
      const status = await send(method, url, KEYS[held])
      if (allowed) expect(status, held).not.toBe(403)
      else expect(status, held).toBe(403)
    }
  })

  it.each([
    ['PATCH', '/api/v2/workspaces/ws/notebooks/nb/'],
    ['PATCH', '/api/v2/workspaces/ws/notebooks//nb'],
    ['PATCH', '//api/v2/workspaces/ws/notebooks/nb'],
    ['PATCH', '/api/v2/workspaces/ws/notebooks/nb?x=/search'],
    ['PATCH', '/api/v2/workspaces/ws/notebooks/%6eb'],
    ['PATCH', '/api/%762/workspaces/ws/notebooks/nb'],
    ['PATCH', '/api/v2%2Fworkspaces/ws/notebooks/nb'],
    ['PATCH', '/API/v2/workspaces/ws/notebooks/nb'],
    ['PATCH', '/api/v2/workspaces/other/../ws/notebooks/nb'],
    ['patch', '/api/v2/workspaces/ws/notebooks/nb'],
    ['PUT', '/api/v2/workspaces/ws/notebooks/nb'],
    ['POST', '/api/v2/workspaces/ws/notebooks/nb?_method=PATCH'],
    ['DELETE', '/api/v2/workspaces/ws/notebooks/nb#/chat'],
    ['DELETE', '/api/v2/workspaces/ws/notebooks/nb'],
    ['HEAD', '/api/v2/workspaces/ws/notebooks/nb'],
  ])('a read key changes nothing with %s %s', async (method, path) => {
    const { send, title } = start()
    await send(method, path, READ_KEY, { title: 'Taken over' })
    expect(title()).toEqual([{ title: 'Mine', deleted_at: null }])
  })

  it('treats a notebook called "search" or "chat" like any other', async () => {
    const { send, all } = start()
    all(`UPDATE notebooks SET id = 'search'`)
    expect(await send('PATCH', '/api/v2/workspaces/ws/notebooks/search', READ_KEY, { title: 'x' })).toBe(403)
    expect(await send('POST', '/api/v2/workspaces/ws/notebooks/search/sources', READ_KEY)).toBe(403)
  })

  it('lets an ingest key change a notebook, but only an admin key delete it', async () => {
    const { send, title } = start()
    const path = '/api/v2/workspaces/ws/notebooks/nb'
    expect(await send('PATCH', path, INGEST_KEY, { title: 'New' })).toBe(200)
    expect(await send('DELETE', path, INGEST_KEY)).toBe(403)
    expect(title()).toEqual([{ title: 'New', deleted_at: null }])
    expect(await send('DELETE', path, ADMIN_KEY)).toBe(200)
    expect(title()).toEqual([{ title: 'New', deleted_at: expect.any(String) }])
  })
})
