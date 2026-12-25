import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keyId } from '../auth'
import { deployment } from './deployment'
import { ADMIN_KEY, INGEST_KEY, MEMORY_KEY } from './fake-env'

/** The agent whose work is undone, and another one. */
const BAD = MEMORY_KEY
const GOOD = INGEST_KEY

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-01T00:00:00Z') }))
afterEach(() => void vi.useRealTimers())
/** Everything after this counts as later. */
const pass = (minutes = 1) => vi.setSystemTime(Date.now() + minutes * 60_000)

function start() {
  const app = deployment()
  const save = async (text: string, writer: string, key?: string) => {
    pass()
    // Each request has its own limit of KV calls.
    app.nextDelivery()
    const { status, body } = await app.call('/api/memories', { text, key }, writer)
    expect(status, JSON.stringify(body)).toBeLessThan(300)
    return body.ref as string
  }
  /** As `memory_delete` will do. */
  const retire = async (ref: string, writer: string) => {
    pass()
    app.all(`UPDATE memories SET retired_at = ?, retired_why = 'deleted', retired_by = 'x', retired_by_key = ? WHERE id = ?`, Date.now() / 1000, await keyId(writer), ref.slice(7))
  }
  const undo = async (body: object = {}, key = ADMIN_KEY) => {
    pass()
    return app.call('/api/memories/undo', { key_ids: [await keyId(BAD)], since: '2026-12-02', ...body }, key)
  }
  const restore = (ref: string, key = ADMIN_KEY) => app.call(`/api/memories/${ref}/restore`, {}, key)
  const active = () => app.all('SELECT text FROM memories WHERE retired_at IS NULL ORDER BY text').map((row) => row.text)
  /** Texts in the keyword index. It has to agree with what is active. */
  const indexed = () => {
    app.all(`INSERT INTO memories_fts(memories_fts, rank) VALUES ('integrity-check', 1)`)
    return app.all(`SELECT m.text FROM memories_fts f JOIN memories m ON m.rowid = f.rowid WHERE memories_fts MATCH 'text' ORDER BY m.text`).map((row) => row.text)
  }
  const dayTwo = () => vi.setSystemTime(Date.parse('2026-12-02T00:00:00Z'))
  return { ...app, save, retire, undo, restore, active, indexed, dayTwo }
}

describe('restoring a memory', () => {
  it('swaps the version in use for the one that is restored', async () => {
    const { save, restore, active, indexed, call } = start()
    const old = await save('text old', GOOD, 'k')
    const now = await save('text new', BAD, 'k')
    expect(await restore(old)).toEqual({ status: 200, body: { ok: true, ref: old, status: 'restored', replaced: { ref: now, written_by: 'memory', written_at: expect.any(String) } } })
    expect([active(), indexed()]).toEqual([['text old'], ['text old']])
    expect((await call(`/api/memories/${now}`)).body.memory.retired).toMatchObject({ why: 'replaced', by: 'admin', replaced_by: old })
    expect((await call(`/api/memories/${old}`)).body.memory.retired).toBeNull()
  })

  it('brings back a deleted entry, with and without a key, and the same text only once', async () => {
    const { save, retire, restore, active, indexed } = start()
    const a = await save('text a', GOOD, 'k')
    const b = await save('text b', GOOD)
    for (const ref of [a, b]) await retire(ref, BAD)
    const again = await save('text b', GOOD)
    expect((await restore(a)).body).toMatchObject({ status: 'restored', replaced: null })
    expect((await restore(b)).body).toMatchObject({ status: 'restored', replaced: { ref: again } })
    expect([active(), indexed()]).toEqual([['text a', 'text b'], ['text a', 'text b']])
  })

  it('retires nothing if the entry is deleted for good at the same moment', async () => {
    const { save, restore, active, db, all } = start()
    const old = await save('old', GOOD, 'k')
    await save('new', GOOD, 'k')
    const batch = db.batch.bind(db)
    db.batch = (statements) => (all('DELETE FROM memories WHERE id = ?', old.slice(7)), batch(statements))
    expect((await restore(old)).status).toBe(404)
    expect(active()).toEqual(['new'])
  })

  it('changes nothing for an entry that is in use, or that does not exist', async () => {
    const { save, restore, active } = start()
    const ref = await save('text', GOOD, 'k')
    expect((await restore(ref)).body).toEqual({ ok: true, ref, status: 'unchanged', replaced: null })
    expect(await restore('memory:none')).toMatchObject({ status: 404, body: { code: 'not_found' } })
    expect(active()).toEqual(['text'])
  })
})

describe('undoing what a key did', () => {
  it('retires what it wrote, brings back what it replaced and deleted, and leaves the rest', async () => {
    const { save, retire, undo, active, indexed, dayTwo } = start()
    await save('text before', BAD)
    await save('text original', GOOD, 'k')
    const deleted = await save('text deleted', GOOD)
    dayTwo()
    await save('text wrong', BAD, 'k')
    await save('text spam', BAD)
    await save('text of another', GOOD)
    await retire(deleted, BAD)
    expect((await undo()).body).toEqual({ ok: true, retired: 2, restored: 2, not_restored: [], done: true, next_cursor: null })
    const expected = ['text before', 'text deleted', 'text of another', 'text original']
    expect([active(), indexed()]).toEqual([expected, expected])
    expect((await undo()).body).toMatchObject({ retired: 0, restored: 0, not_restored: [], done: true })
    expect(active()).toEqual(expected)
  })

  it.each<[string, Array<[string, 'good' | 'bad']>, string[]]>([
    ['the version before all of its own', [['1', 'good'], ['2', 'bad'], ['3', 'bad']], ['1']],
    ['the later one of two that it replaced', [['1', 'good'], ['2', 'bad'], ['3', 'good'], ['4', 'bad']], ['3']],
    ['nothing if there was none before', [['1', 'bad'], ['2', 'bad']], []],
    ['its first text, if it went back to that', [['1', 'good'], ['2', 'bad'], ['1', 'bad']], ['1']],
  ])('brings back %s', async (_name, versions, expected) => {
    const { save, undo, active, dayTwo, all } = start()
    dayTwo()
    for (const [text, who] of versions) await save(text, who === 'bad' ? BAD : GOOD, 'k')
    expect((await undo()).body).toMatchObject({ retired: 1, restored: expected.length, not_restored: [] })
    expect(active()).toEqual(expected)
    if (expected.length > 0) expect(all('SELECT written_by FROM memories WHERE retired_at IS NULL')).toEqual([{ written_by: 'ingest' }])
  })

  it('names what it does not bring back, because another key saved the entry since', async () => {
    const { save, retire, undo, active, dayTwo } = start()
    await save('1', GOOD, 'k')
    const other = await save('1', GOOD, 'gone')
    dayTwo()
    await save('2', BAD, 'k')
    const second = await save('2 again', GOOD, 'k')
    await save('2', BAD, 'k')
    await save('3', GOOD, 'k')
    await save('2', BAD, 'gone')
    await retire(await save('3', GOOD, 'gone'), GOOD)
    const { body } = await undo()
    expect(body).toMatchObject({ retired: 0, restored: 0, done: true })
    expect(body.not_restored.sort()).toEqual([second, other].sort())
    // Also in steps: each is named once.
    const named: string[] = []
    for (let cursor: string | null | undefined; cursor !== null; ) {
      const step = (await undo({ limit: 1, cursor })).body
      named.push(...step.not_restored)
      cursor = step.next_cursor
    }
    expect(named.sort()).toEqual([second, other].sort())
    expect(active()).toEqual(['3'])
  })

  it('brings back a deleted text that the key then saved itself, also with a step in between', async () => {
    const { save, retire, undo, active, all, dayTwo } = start()
    const original = await save('text', GOOD)
    dayTwo()
    await retire(original, BAD)
    await save('text', BAD)
    await undo({ limit: 1, cursor: (await undo({ limit: 1 })).body.next_cursor ?? undefined })
    expect(active()).toEqual(['text'])
    expect(all('SELECT written_by FROM memories WHERE retired_at IS NULL')).toEqual([{ written_by: 'ingest' }])
  })

  it('leaves an older version in use that an admin has restored meanwhile', async () => {
    const { save, retire, restore, undo, active, dayTwo } = start()
    const older = await save('1', GOOD, 'k')
    const newer = await save('2', GOOD, 'k')
    dayTwo()
    await retire(newer, BAD)
    await restore(older)
    expect(await undo()).toMatchObject({ status: 200, body: { retired: 0, restored: 0, not_restored: [] } })
    expect(active()).toEqual(['1'])
  })

  it('does not name an older version when a later one is back already', async () => {
    const { save, undo, active, dayTwo } = start()
    dayTwo()
    for (const [text, who] of [['1', GOOD], ['2', BAD], ['3', GOOD], ['4', BAD], ['5', GOOD], ['6', BAD]]) await save(text, who, 'k')
    for (let cursor: string | null | undefined; cursor !== null; ) {
      const { body } = await undo({ limit: 1, cursor })
      expect(body.not_restored).toEqual([])
      cursor = body.next_cursor
    }
    expect((await undo()).body.not_restored).toEqual([])
    expect(active()).toEqual(['5'])
  })

  it.each([['at once', []], ['after only one of them was undone', ['a']], ['after only the other', ['b']], ['after each by itself', ['a', 'b']]])('undoes two keys that wrote the same entries in any order: %s', async (_name, before) => {
    const { save, undo, all, dayTwo, call, env, indexed } = start()
    env.MEMORY_WRITES = { limit: async () => ({ success: true }) }
    const other = (await call('/api/auth/keys', { name: 'other', scope: 'memory' }, ADMIN_KEY)).body.apiKey
    const ids: Record<string, string> = { a: await keyId(BAD), b: await keyId(other) }
    // Every order of one to four saves by the two and by a good one, each order with a `key` of its own.
    let orders = ['']
    const every: string[] = []
    for (let n = 0; n < 4; n++) every.push(...(orders = orders.flatMap((order) => ['a', 'b', 'g'].map((who) => order + who))))
    for (const order of every) await save(`text ${order} 0`, GOOD, order)
    dayTwo()
    for (const order of every) for (const [n, who] of [...order].entries()) await save(`text ${order} ${n + 1}`, { a: BAD, b: other, g: GOOD }[who]!, order)

    for (const who of before) await undo({ key_ids: [ids[who]] })
    for (let cursor: string | null | undefined; cursor !== null; ) cursor = (await undo({ key_ids: [ids.b, ids.a], limit: 7, cursor })).body.next_cursor
    const found = Object.fromEntries(all('SELECT key, text FROM memories WHERE retired_at IS NULL').map((row) => [row.key, row.text]))
    expect(found).toEqual(Object.fromEntries(every.map((order) => [order, `text ${order} ${order.lastIndexOf('g') + 1}`])))
    expect(indexed()).toHaveLength(120)
    expect((await undo({ key_ids: [ids.a, ids.b] })).body).toMatchObject({ retired: 0, restored: 0 })
  }, 20_000)

  it('does not take a version that was undone for one that someone saved', async () => {
    const { save, undo, active, dayTwo } = start()
    await save('good', GOOD, 'k')
    dayTwo()
    await save('bad', BAD, 'k')
    await save('bad too', ADMIN_KEY, 'k')
    for (const key of [ADMIN_KEY, BAD]) await undo({ key_ids: [await keyId(key)] })
    expect(active()).toEqual(['good'])
  })

  it('does not name a deleted text that is in use again', async () => {
    const { save, retire, undo, active, dayTwo } = start()
    const ref = await save('x', GOOD)
    dayTwo()
    await retire(ref, BAD)
    await save('x', GOOD)
    expect((await undo()).body).toMatchObject({ retired: 0, restored: 0, not_restored: [] })
    expect(active()).toEqual(['x'])
  })

  it('can be repeated for a key that only deleted', async () => {
    const { save, retire, undo, active, dayTwo } = start()
    const ref = await save('x', GOOD)
    dayTwo()
    await retire(ref, BAD)
    expect((await undo()).body).toMatchObject({ restored: 1 })
    expect(await undo()).toMatchObject({ status: 200, body: { retired: 0, restored: 0, not_restored: [], done: true } })
    expect(active()).toEqual(['x'])
  })

  it('does not bring back what an admin key had undone', async () => {
    const { save, undo, active, dayTwo } = start()
    dayTwo()
    await save('poison', BAD, 'k')
    await undo()
    await save('by admin', ADMIN_KEY)
    expect((await undo({ key_ids: [await keyId(ADMIN_KEY)] })).body).toMatchObject({ retired: 1, restored: 0 })
    expect(active()).toEqual([])
  })

  it('leaves a text deleted that its writer deleted later', async () => {
    const { save, retire, undo, active, dayTwo } = start()
    const first = await save('x', GOOD)
    dayTwo()
    await retire(first, BAD)
    await retire(await save('x', GOOD), GOOD)
    expect((await undo()).body).toMatchObject({ restored: 0, not_restored: [first] })
    expect(active()).toEqual([])
  })

  it('keeps what another key saves while the step runs', async () => {
    const { save, undo, active, dayTwo, db, all } = start()
    const old = await save('old', GOOD, 'k')
    dayTwo()
    await save('bad', BAD, 'k')
    const batch = db.batch.bind(db)
    db.batch = (statements) => {
      all(`UPDATE memories SET retired_at = 1, retired_why = 'replaced', retired_by = 'g', retired_by_key = 'g' WHERE retired_at IS NULL`)
      all(`INSERT INTO memories (id, namespace, key, kind, text, text_hash, written_by, written_by_key, via, written_at) VALUES ('new', 'default', 'k', 'fact', 'new', 'h', 'g', 'g', 'api', 1)`)
      return batch(statements)
    }
    expect(await undo()).toMatchObject({ status: 200, body: { retired: 0, restored: 0, not_restored: [old] } })
    expect(active()).toEqual(['new'])
  })

  it('misses nothing between steps, also without keys', async () => {
    const { save, undo, active, dayTwo } = start()
    dayTwo()
    for (const text of ['a', 'b', 'c', 'd']) await save(text, BAD)
    for (let cursor: string | null | undefined; cursor !== null; ) cursor = (await undo({ limit: 1, cursor })).body.next_cursor
    expect(active()).toEqual([])
  })

  it('leaves what the key deleted after `until`', async () => {
    const { save, retire, undo, active, dayTwo } = start()
    const ref = await save('x', GOOD)
    dayTwo()
    await save('spam', BAD)
    vi.setSystemTime(Date.parse('2026-12-03T12:00:00Z'))
    await retire(ref, BAD)
    expect((await undo({ until: '2026-12-03' })).body).toMatchObject({ retired: 1, restored: 0 })
    expect(active()).toEqual([])
  })

  it('stays within the time that was asked for', async () => {
    const { save, undo, active, dayTwo } = start()
    await save('day one', BAD, 'k')
    dayTwo()
    await save('day two', BAD, 'k')
    vi.setSystemTime(Date.parse('2026-12-03T12:00:00Z'))
    await save('day three', BAD)
    expect((await undo({ until: '2026-12-03' })).body).toMatchObject({ retired: 1, restored: 1 })
    expect(active()).toEqual(['day one', 'day three'])
  })

  it('does not touch the work of a new key with the same name', async () => {
    const { call, save, undo, active, dayTwo } = start()
    dayTwo()
    await save('leaked', BAD)
    await call('/api/auth/keys/memory', {}, ADMIN_KEY, 'DELETE')
    const { body } = await call('/api/auth/keys', { name: 'memory', scope: 'memory' }, ADMIN_KEY)
    await save('new', body.apiKey)
    await undo()
    expect(active()).toEqual(['new'])
  })

  /** Many overlapping saves and deletions, the same in each run. */
  async function busy() {
    const app = start()
    vi.setSystemTime(Date.parse('2026-12-01T00:00:00Z'))
    app.env.MEMORY_WRITES = { limit: async () => ({ success: true }) }
    let seed = 7
    const random = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16) % n
    for (let i = 0; i < 160; i++) {
      if (i === 40) app.dayTwo()
      const who = random(3) ? BAD : GOOD
      const ref = await app.save(`text ${random(9)}`, who, random(4) ? `k${random(8)}` : undefined)
      if (random(4) === 0) await app.retire(ref, random(2) ? BAD : GOOD)
    }
    return app
  }

  it('ends the same in many steps, also when a step is done twice', async () => {
    const one = await busy()
    const total = (await one.undo()).body
    expect(total).toMatchObject({ done: true })
    expect(total.retired).toBeGreaterThan(5)
    expect(total.restored).toBeGreaterThan(3)
    expect(total.not_restored.length).toBeGreaterThan(0)

    const many = await busy()
    const sum = { retired: 0, restored: 0 }
    const named: string[] = []
    let cursor: string | undefined
    for (let step = 0; ; step++) {
      const { body } = await many.undo({ limit: 2, cursor })
      // As if the first reply was lost: the same call goes on with what is left.
      const again = (await many.undo({ limit: 2, cursor })).body
      named.push(...body.not_restored, ...again.not_restored)
      sum.retired += body.retired + again.retired
      sum.restored += body.restored + again.restored
      if (body.done) break
      expect(step).toBeLessThan(200)
      cursor = body.next_cursor
    }
    expect(many.active()).toEqual(one.active())
    expect(sum).toEqual({ retired: total.retired, restored: total.restored })
    const texts = (app: typeof one, refs: string[]) => [...new Set(refs)].map((ref) => app.all('SELECT rowid AS n FROM memories WHERE id = ?', ref.slice(7))[0].n).sort()
    expect(texts(many, named)).toEqual(texts(one, total.not_restored))
    const before = one.active()
    const repeated = (await one.undo()).body
    expect(repeated).toMatchObject({ retired: 0, restored: 0 })
    expect(repeated.not_restored).toEqual(total.not_restored)
    expect(one.active()).toEqual(before)
    one.indexed()
  })

  it('changes nothing if the step fails halfway', async () => {
    const { save, undo, active, all, dayTwo } = start()
    await save('old', GOOD, 'k')
    dayTwo()
    await save('new', BAD, 'k')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    all(`CREATE TRIGGER broken BEFORE UPDATE OF retired_at ON memories WHEN new.retired_at IS NULL BEGIN SELECT RAISE(ABORT, 'no'); END`)
    expect((await undo()).status).toBe(500)
    expect(active()).toEqual(['new'])
  })

  it('reads only what the key did', async () => {
    const { undo, all, db, save, dayTwo } = start()
    dayTwo()
    await save('x', BAD, 'k')
    const sql: string[] = []
    const prepare = db.prepare
    db.prepare = (text: string) => (sql.push(text), prepare(text))
    await undo()
    const plans = sql.filter((text) => /UNION ALL|AS settled/.test(text)).map((text) =>
      all(`EXPLAIN QUERY PLAN ${text}`, ...Array(text.includes('?6') ? 6 : 4).fill('[]')).map((row) => row.detail).join('; '))
    expect(plans).toHaveLength(2)
    for (const plan of plans) expect(plan).not.toMatch(/SCAN (m|memories)\b/)
    expect(plans[0]).toContain('idx_memories_writer_key (written_by_key=? AND rowid>?)')
    expect(plans[0]).toContain('idx_memories_retired_by (retired_by_key=? AND rowid>?)')
    expect(plans[0]).not.toContain('TEMP B-TREE')
  })

  it.each([
    [{ key_ids: ['memory'] }], [{ key_ids: undefined }], [{ key_ids: [] }], [{ key_ids: '0123456789abcdef' }], [{ key_ids: Array(21).fill('0123456789abcdef') }], [{ since: undefined }], [{ since: 'yesterday' }], [{ until: 'now' }],
    [{ until: '2026-12-01' }], [{ cursor: 'x' }], [{ cursor: '1_0' }], [{ limit: 0 }], [{ limit: '5' }], [{ sinse: '2026-12-02' }],
  ])('refuses %j', async (body) => {
    const { save, undo, active } = start()
    vi.setSystemTime(Date.parse('2026-12-02T00:00:00Z'))
    await save('x', BAD)
    expect(await undo(body)).toMatchObject({ status: 400, body: { code: 'invalid_input' } })
    expect(active()).toEqual(['x'])
  })

  it('says so when no key with this id did anything', async () => {
    expect(await start().undo({ key_ids: [await keyId(BAD), '0123456789abcdef'] })).toMatchObject({ status: 404, body: { code: 'not_found' } })
  })
})

describe('who may repair memories', () => {
  it.each([MEMORY_KEY, INGEST_KEY])('refuses keys below admin', async (key) => {
    const { save, undo, restore, call, active } = start()
    const old = await save('old', GOOD, 'k')
    await save('new', BAD, 'k')
    expect((await undo({}, key)).status).toBe(403)
    expect((await restore(old, key)).status).toBe(403)
    for (const path of ['/api/memories//undo', '/api/memories/undo/', '/api/memories/%75ndo', `/api/memories/${encodeURIComponent(old)}/restore`]) {
      expect((await call(path, {}, key)).status, path).toBeGreaterThanOrEqual(403)
    }
    expect(active()).toEqual(['new'])
  })
})
