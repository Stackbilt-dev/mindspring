import { expect, it } from 'vitest'
import { deployment } from './deployment'
import { ADMIN_KEY } from './fake-env'

const ROOT = '/api/v2/workspaces/w/notebooks'

it.each<[path: string, body?: object]>([
  [''],
  ['/sources'],
  ['/chunks'],
  ['/artifacts'],
  ['/search', { query: 'q' }],
  ['/chat', { message: 'q' }],
  ['/artifacts', { template: 'briefing_doc' }],
])('returns 404 for %s %j of a notebook that is deleted or in another workspace', async (path, body) => {
  const app = deployment()
  for (const [id, workspace, deleted] of [['here', 'w', null], ['gone', 'w', '2026-01-01'], ['other', 'x', null]])
    app.all(
      `INSERT INTO notebooks (id, workspace_id, title, type, instructions, created_at, updated_at, deleted_at) VALUES (?, ?, 'N', 'dev_docs', '', '', '', ?)`,
      id, workspace, deleted
    )
  for (const id of ['gone', 'other', 'never'])
    expect(await app.call(`${ROOT}/${id}${path}`, body, ADMIN_KEY)).toMatchObject({ status: 404, body: { error: 'notebook not found' } })
  expect((await app.call(`${ROOT}/here${path}`, body, ADMIN_KEY)).status).not.toBe(404)
})
