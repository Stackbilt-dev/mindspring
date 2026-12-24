import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const migrations = new URL('../migrations/', import.meta.url)

/**
 * The parts of the D1 API that the Worker uses, on real SQLite with the real
 * migrations. Enforces https://developers.cloudflare.com/d1/platform/limits/.
 */
export function d1() {
  const sqlite = new DatabaseSync(':memory:')
  for (const file of readdirSync(migrations).sort()) sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'))
  const calls = { queries: 0, writes: 0, failBatch: 0, limit: Infinity }
  /** Set `calls.limit`, and `calls.queries` to 0 at the start of each Worker run. */
  const count = () => {
    if (++calls.queries > calls.limit) throw new Error('D1_ERROR: too many queries in one Worker invocation')
  }

  const prepare = (sql, params = []) => {
    if (Buffer.byteLength(sql) > 100_000) throw new Error('D1_ERROR: statement too long')
    if (params.length > 100) throw new Error('D1_ERROR: too many SQL variables')
    if (params.some((p) => typeof p === 'string' && Buffer.byteLength(p) > 2_000_000)) throw new Error('D1_ERROR: string or blob too big')
    const run = () => {
      const before = sqlite.prepare('SELECT total_changes() AS n').get().n
      const results = sqlite.prepare(sql).all(...params)
      const changes = sqlite.prepare('SELECT total_changes() AS n').get().n - before
      calls.writes += changes
      return { results, success: true, meta: { changes } }
    }
    const query = async (fn) => {
      count()
      return fn()
    }
    return {
      bind: (...values) => prepare(sql, values),
      first: () => query(() => run().results[0] ?? null),
      all: () => query(run),
      run: () => query(run),
      execute: run,
    }
  }
  return {
    sqlite,
    calls,
    prepare: (sql) => prepare(sql),
    /** One transaction. Set `calls.failBatch` to n to make the nth one from now fail halfway. */
    async batch(statements) {
      count()
      const fails = calls.failBatch > 0 && --calls.failBatch === 0
      sqlite.exec('BEGIN')
      try {
        const results = statements.map((statement, i) => {
          if (fails && i === Math.floor(statements.length / 2)) throw new Error('D1_ERROR: storage reset')
          return statement.execute()
        })
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
  }
}
