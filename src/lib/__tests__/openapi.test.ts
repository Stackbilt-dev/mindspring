import { beforeEach, expect, it, vi } from 'vitest'
import openapi from '../../../openapi.yaml?raw'
import { deployment } from './deployment'
import { ADMIN_KEY, INGEST_KEY, READ_KEY } from './fake-env'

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

it.each(operations())('openapi.yaml lists the replies of $method $path to a missing key, a weak key and a bad request', async ({ method, path, codes }) => {
  const url = path.replace(/\{\w+\}/g, 'missing')
  const reply = async (key: string, body: object = {}) => {
    const app = deployment()
    Object.assign(app.env.UPLOADS_BUCKET, { put: async () => null })
    return (await app.call(url, method === 'GET' ? undefined : body, key, method)).status
  }

  expect(await reply('')).toBe(401)
  expect(codes).toContain(401)
  const forbidden = (await Promise.all([reply(READ_KEY), reply(INGEST_KEY)])).includes(403)
  expect(codes.includes(403), 'lists 403').toBe(forbidden)
  const bodies = [{}, { title: 'T', type: 'dev_docs' }, { title: 'T', type: 'markdown', sourceUploadId: 'missing' }, { type: 'wrong' }, { template: 'briefing_doc' }, { query: 'words', message: 'words' }]
  for (const body of bodies) {
    expect(codes, `after ${JSON.stringify(body)}`).toContain(await reply(ADMIN_KEY, body))
  }
})
