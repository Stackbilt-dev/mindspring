import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'

const read = (file) => readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8')
const FIRST = read('0002_mindspring_v2_core.sql')
const SECOND = read('0003_mindspring_v2_phase1_soft_delete_and_types.sql')

/** In one transaction, as D1 does it. There, PRAGMA foreign_keys has no effect. */
function migrate(db, sql) {
  db.exec('BEGIN')
  try {
    db.exec(sql)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}
function database() {
  const db = new DatabaseSync(':memory:')
  migrate(db, FIRST)
  db.exec("INSERT INTO notebooks VALUES ('n', 'w', 'Mine', NULL, 'dev_docs', '', 't', 't')")
  return db
}
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
const source = "INSERT INTO sources (id, workspace_id, notebook_id, title, type, r2_object_key, content_hash, created_at) VALUES ('s', 'w', 'n', 'S', 'txt', 'k', 'h', 't')"
const session = "INSERT INTO chat_sessions (id, workspace_id, notebook_id, created_at) VALUES ('c', 'w', 'n', 't')"
const artifact = "INSERT INTO artifacts (id, workspace_id, notebook_id, title, template, content, snapshot_hashes, created_at) VALUES ('a', 'w', 'n', 'A', 'briefing_doc', 'text', '', 't')"

it.each([['sources', source], ['chat_sessions', session], ['artifacts', artifact]])('the second migration stops when it would delete %s', (table, insert) => {
  const db = database()
  db.exec(insert)
  expect(() => migrate(db, SECOND)).toThrow('notebook content would be lost, see docs/UPGRADING.md')
  expect([count(db, 'notebooks'), count(db, table)]).toEqual([1, 1])
})

it('the second migration keeps notebooks without content', () => {
  const db = database()
  migrate(db, SECOND)
  expect(db.prepare('SELECT id, title, deleted_at FROM notebooks').all()).toEqual([{ id: 'n', title: 'Mine', deleted_at: null }])
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%lost%'").all()).toEqual([])
})

it('the second migration names the column when it had run already, as docs/UPGRADING.md says', () => {
  const db = database()
  migrate(db, SECOND)
  db.exec(source)
  expect(() => migrate(db, SECOND)).toThrow('duplicate column name: deleted_at')
  expect(count(db, 'sources')).toBe(1)
})
