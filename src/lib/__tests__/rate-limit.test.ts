import { describe, expect, it } from 'vitest'
import { deployment } from './deployment'
import { ADMIN_KEY, backgroundWork } from './fake-env'

type App = ReturnType<typeof deployment>

/** The status codes of a number of requests in a row. */
async function repeat(app: App, times: number, path: string, body?: unknown) {
  const counts: Record<number, number> = {}
  for (let i = 0; i < times; i++) {
    const { status } = await app.call(path, body, ADMIN_KEY)
    counts[status] = (counts[status] ?? 0) + 1
    await backgroundWork()
  }
  return counts
}

/** Not the seconds around a new minute, when the count starts again. */
const steady = () => new Promise((resolve) => setTimeout(resolve, Date.now() % 60_000 > 50_000 ? 60_100 - (Date.now() % 60_000) : 0))

describe('rate limits', () => {
  it('allow as many requests as documented', async () => {
    await steady()
    for (const [path, limit, body] of [['/api/uploads/none/status', 60], ['/api/uploads', 20, {}], ['/api/chat', 20, {}], ['/api/search?q=x', 60], ['/api/conversations', 60], ['/api/v2/workspaces/w/notebooks', 30]] as const) {
      const counts = await repeat(deployment(), limit + 2, path, body)
      expect(counts[429], path).toBe(2)
    }
  }, 90_000)

  it('count each kind of request on its own', async () => {
    await steady()
    const app = deployment()
    await repeat(app, 25, '/api/uploads/none/status')
    expect((await repeat(app, 1, '/api/uploads', {}))[429]).toBeUndefined()
    await repeat(app, 25, '/api/conversations')
    expect((await repeat(app, 1, '/api/chat', {}))[429]).toBeUndefined()
  }, 90_000)
})
