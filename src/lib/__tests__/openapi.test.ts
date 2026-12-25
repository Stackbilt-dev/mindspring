import { beforeEach, expect, it, vi } from 'vitest'
import openapi from '../../../openapi.yaml?raw'
import worker from '../../index'
import { deployment } from './deployment'
import { ADMIN_KEY, INGEST_KEY, READ_KEY, fakeContext } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})

/** Each operation under `paths:` with the status codes it lists. */
function operations() {
  const found: Array<{ method: string; path: string; codes: number[] }> = []
  let path = ''
  for (const line of openapi.replaceAll('\r', '').split('\n')) {
    if (/^\S/.test(line)) path = ''
    path = /^ {2}(\/\S+):$/.exec(line)?.[1] ?? path
    const method = path && /^ {4}(get|post|put|patch|delete):$/.exec(line)?.[1]
    if (method) found.push({ method: method.toUpperCase(), path, codes: [] })
    const code = path && /^ {8}'(\d{3})':$/.exec(line)?.[1]
    if (code) found.at(-1)!.codes.push(Number(code))
  }
  return found
}

it('finds the operations', () => expect(operations().length).toBeGreaterThan(40))

/** Requests that something in the API refuses. */
const BODIES = [
  { key_ids: ['0123456789abcdef'], since: '2026-01-01' },
  {}, { title: 'T', type: 'dev_docs' }, { title: 'T', type: 'markdown', sourceUploadId: 'missing' }, { type: 'wrong' },
  { template: 'briefing_doc' }, { query: 'words', message: 'words' }, { cursor: 1 }, { id: 'missing' }, { parts: [] },
]
const QUERIES = ['', '?q=words&cursor=wrong', '?partNumber=1&multipartUploadId=missing']

it.each(operations())('openapi.yaml lists how $method $path refuses a request', async ({ method, path, codes }) => {
  const sends = method === 'POST' || method === 'PATCH'
  const send = async (key: string, query = '', body: object = {}, length?: number) => {
    const { env } = deployment()
    Object.assign(env.UPLOADS_BUCKET, { put: async () => null })
    const headers = new Headers({ 'X-API-Key': key, 'Content-Type': 'application/json', ...(length ? { 'Content-Length': String(length) } : {}) })
    const request = new Request('https://example.test' + path.replace(/\{\w+\}/g, 'missing') + query, { method, headers, body: sends ? JSON.stringify(body) : undefined })
    return (await worker.fetch(request, env, fakeContext)).status
  }

  const replies = [await send(''), await send(READ_KEY), await send(INGEST_KEY)]
  for (const query of QUERIES) for (const body of sends ? BODIES : [{}]) replies.push(await send(ADMIN_KEY, query, body))
  // Any path under /api/conversations refuses this, but only these two have a limit.
  if (/conversations$|similar$/.test(path)) replies.push(await send(ADMIN_KEY, '?limit=0'))
  if (sends) replies.push(await send(ADMIN_KEY, '', {}, 2_000_000_000))

  const refusals = (list: number[]) => [...new Set(list)].filter((code) => [400, 401, 403, 404, 413].includes(code)).sort()
  expect(refusals(codes)).toEqual(refusals(replies))
})
