import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { emptySearchNote, listChunkIds, notebookExists } from '../src/lib/v2-store'

const migrations = new URL('../migrations/', import.meta.url)
let env

/** The part of the D1 API these functions use, on real SQLite with the real migrations. */
function d1(db) {
  const prepare = (sql, params = []) => ({
    bind: (...values) => prepare(sql, values),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
  })
  return { prepare: (sql) => prepare(sql) }
}

beforeEach(() => {
  const db = new DatabaseSync(':memory:')
  for (const file of readdirSync(migrations).sort()) db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  const insert = (table, row) =>
    db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row))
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
  env = { DB: d1(db) }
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

  it('pages through chunk IDs in order', async () => {
    expect(await listChunkIds(env, '', 3)).toEqual(['c1', 'c2', 'c3'])
    expect(await listChunkIds(env, 'c3', 3)).toEqual(['c4', 'c5', 'd1'])
  })
})
