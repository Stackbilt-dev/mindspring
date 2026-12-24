import { beforeEach, describe, expect, it } from 'vitest'
import { d1 } from './d1.mjs'
import { emptySearchNote, getNotebook, listChunkIds, listNotebooks, notebookExists } from '../src/lib/v2-store'

let env

beforeEach(() => {
  const db = d1()
  const insert = (table, row) =>
    db.sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row))
  const notebook = (id, workspace_id, deleted_at = null) =>
    insert('notebooks', { id, workspace_id, title: id, type: 'dev_docs', instructions: '', created_at: 'now', updated_at: 'now', deleted_at })
  notebook('full', 'w')
  notebook('empty', 'w')
  notebook('other', 'elsewhere')
  notebook('deleted', 'w', 'now')
  for (const id of ['full', 'other', 'deleted']) {
    insert('sources', { id: `s-${id}`, workspace_id: 'w', notebook_id: id, title: id, type: 'txt', r2_object_key: 'k', content_hash: id, status: 'indexed', created_at: 'now' })
  }
  const chunk = (id, notebook_id, workspace_id) =>
    insert('chunks', { id, workspace_id, notebook_id, source_id: `s-${notebook_id}`, content: 'x', chunk_hash: id, char_start: 0, char_end: 1, created_at: 'now' })
  for (const n of [4, 1, 5, 3, 2]) chunk(`c${n}`, 'full', 'w')
  chunk('d1', 'deleted', 'w')
  chunk('o1', 'other', 'elsewhere')
  env = { DB: db }
})

describe('notebook SQL', () => {
  it('finds a notebook only in its workspace and only until it is deleted', async () => {
    expect(await notebookExists(env, 'w', 'full')).toBe(true)
    expect(await notebookExists(env, 'w', 'other')).toBe(false)
    expect(await notebookExists(env, 'w', 'deleted')).toBe(false)
  })

  it('adds a note only for a notebook or workspace that has chunks', async () => {
    expect(await emptySearchNote(env, 'w', 'full')).toContain('not searchable yet')
    expect(await emptySearchNote(env, 'w')).toContain('not searchable yet')
    for (const id of ['empty', 'other', 'deleted']) expect(await emptySearchNote(env, 'w', id)).toBeNull()
    expect(await emptySearchNote(env, 'nowhere')).toBeNull()
  })

  it('counts the sources and chunks of each notebook', async () => {
    const counts = ({ id, source_count, chunk_count }) => [id, source_count, chunk_count]
    env.DB.sqlite.exec(`INSERT INTO sources (id, workspace_id, notebook_id, title, type, r2_object_key, content_hash, created_at, deleted_at)
      VALUES ('s2', 'w', 'full', 't', 'txt', 'k', 'h', '', NULL), ('s3', 'w', 'full', 't', 'txt', 'k', 'h', '', 'now')`)
    expect((await listNotebooks(env, 'w')).map(counts).sort()).toEqual([['empty', 0, 0], ['full', 2, 5]])
    expect(counts(await getNotebook(env, 'w', 'full'))).toEqual(['full', 2, 5])
    for (const id of ['other', 'deleted']) expect(await getNotebook(env, 'w', id)).toBeNull()
  })

  it('counts a notebook with 1,000 sources quickly', async () => {
    const numbers = 'WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 5000)'
    env.DB.sqlite.exec(`${numbers} INSERT INTO sources (id, workspace_id, notebook_id, title, type, r2_object_key, content_hash, created_at)
      SELECT 'many' || n, 'w', 'full', 't', 'txt', 'k', 'h', '' FROM i WHERE n <= 1000`)
    env.DB.sqlite.exec(`${numbers} INSERT INTO chunks (id, workspace_id, notebook_id, source_id, content, chunk_hash, char_start, char_end, created_at)
      SELECT 'many' || n, 'w', 'full', 'many' || (1 + n % 1000), 'x', n, 0, 1, '' FROM i`)
    const started = performance.now()
    expect((await listNotebooks(env, 'w')).find((n) => n.id === 'full')).toMatchObject({ source_count: 1001, chunk_count: 5005 })
    expect(await getNotebook(env, 'w', 'full')).toMatchObject({ source_count: 1001, chunk_count: 5005 })
    // A few milliseconds. Pairing every source with every chunk takes seconds.
    expect(performance.now() - started).toBeLessThan(1000)
  }, 60_000)

  it('counts chunks from an index, without reading other notebooks', () => {
    const plan = env.DB.sqlite.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM chunks WHERE notebook_id = 'full'").all()
    expect(plan.map((step) => step.detail)).toEqual([expect.stringContaining('COVERING INDEX idx_chunks_notebook')])
  })

  it('pages through chunk IDs in order', async () => {
    expect(await listChunkIds(env, '', 3)).toEqual(['c1', 'c2', 'c3'])
    expect(await listChunkIds(env, 'c3', 3)).toEqual(['c4', 'c5', 'd1'])
  })
})
