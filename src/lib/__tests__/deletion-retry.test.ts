import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chat, deployment, turns } from './deployment'
import { ADMIN_KEY } from './fake-env'

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

type App = ReturnType<typeof deployment>
const remove = (app: App) => app.call('/api/conversations/a', {}, ADMIN_KEY, 'DELETE')
const down = (what: string) => async () => { throw new Error(`${what} is down`) }

/** Makes D1 call number `at` go wrong once. Returns whether it came to that. */
function breakOnce(app: App, at: number, how: string) {
  const db = app.env.DB!
  const { prepare, batch } = db
  let calls = 0
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    if (++calls !== at) return work()
    if (how === 'fails') throw new Error('D1 failed once')
    const done = how === 'is killed' ? null : await work()
    if (how === 'loses the reply') throw new Error('Network connection lost')
    return done ?? app.kill()
  }
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const { bind, first, all, run: runIt } = statement
    return Object.assign(statement, {
      bind: (...params: unknown[]) => wrap(bind.apply(statement, params)),
      first: (...args: []) => run(() => first.apply(statement, args)),
      all: () => run(() => all.call(statement)),
      run: () => run(() => runIt.call(statement)),
    })
  }
  db.prepare = ((sql: string) => wrap(prepare.call(db, sql))) as typeof prepare
  db.batch = ((statements: D1PreparedStatement[]) => run(() => batch.call(db, statements))) as typeof batch
  return () => {
    Object.assign(db, { prepare, batch })
    return calls >= at
  }
}

describe('a retry of a deletion', () => {
  it.each(['fails', 'loses the reply', 'is killed', 'is killed after it'])(
    'still comes when the queue takes no newer one and any one D1 call %s',
    async (how) => {
      const clean = deployment()
      await clean.upload([chat('b', turns(2))])
      let at = 1
      for (; ; at++) {
        const app = deployment()
        await app.upload([chat('a', turns(2)), chat('b', turns(2))])
        const { deleteByIds } = app.index
        const { send } = app.env.INGESTION_QUEUE
        app.index.deleteByIds = down('Vectorize')
        await remove(app)
        await app.deliver(1)
        const waiting = app.sent.splice(0)
        expect(waiting).toHaveLength(1)

        await remove(app)
        app.env.INGESTION_QUEUE.send = down('The queue')
        const mend = breakOnce(app, at, how)
        await app.deliver()
        const broken = mend()
        expect(app.deadLetters.splice(0)).toHaveLength(1)

        Object.assign(app.env.INGESTION_QUEUE, { send })
        app.index.deleteByIds = deleteByIds
        app.sent.push(...waiting)
        await app.deliver()
        expect((await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).body, `call ${at}`).toMatchObject({ finished: true, problem: null })
        expect(app.state(), `call ${at}`).toEqual(clean.state())
        if (!broken) break
      }
      expect(at).toBeGreaterThan(4)
    }
  )

  it('counts once when two are sent in the same millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const app = deployment()
    await app.upload([chat('a', turns(2))])
    let tries = 0
    app.index.deleteByIds = async () => {
      tries++
      throw new Error('daily limit')
    }
    for (let request = 0; request < 5; request++) await remove(app)
    await app.deliver(5)
    expect([app.sent.length, tries]).toEqual([5, 5])
    await app.deliver(5)
    expect([app.sent.length, tries]).toEqual([1, 6])
  })

  it.each(['stands still', 'goes back'])('is followed by one that counts, also when the clock %s', async (how) => {
    let now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => (how === 'goes back' ? (now -= 60_000) : now))
    const app = deployment()
    await app.upload([chat('a', turns(2))])
    let tries = 0
    app.index.deleteByIds = async () => {
      tries++
      throw new Error('daily limit')
    }
    await remove(app)
    await app.deliver(20)
    expect([app.sent.length, tries]).toEqual([1, 20])
  })

  it('is there until the work is done, whatever the clock says and whichever runs fail', async () => {
    let seed = 7
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
    let now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let failures = 0
    for (let history = 0; history < 40; history++) {
      const app = deployment()
      const ids = ['a', 'b', 'c', 'd']
      await app.upload(ids.map((id) => chat(id, turns(2))))
      const { deleteByIds } = app.index
      app.index.deleteByIds = async (keys) => {
        if (random(2)) return deleteByIds(keys)
        failures++
        return random(2) ? app.kill() : down('Vectorize')()
      }
      for (const id of ids) {
        await app.call(`/api/conversations/${id}`, {}, ADMIN_KEY, 'DELETE')
        for (let run = 0; app.sent.length > 0; run++) {
          expect(run, `history ${history}`).toBeLessThan(200)
          await app.deliver(1)
          now += [0, 0, 300_000, -300_000, 86_400_000, -86_400_000][random(6)]
        }
        // No message is left, so nothing may be left to do.
        expect((await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).body, `history ${history}, ${id}`).toMatchObject({ finished: true, problem: null })
      }
    }
    expect(failures).toBeGreaterThan(50)
  })

  it('counts also when it follows a run that went well and sent a message without a number', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    // Which of two in the same millisecond counts is random, so try more than once.
    for (let round = 0; round < 8; round++) {
      const app = deployment()
      await app.upload(Array.from({ length: 140 }, (_, n) => chat(`c${n}`, turns(1))))
      const { deleteByIds } = app.index
      let run = 0
      app.index.deleteByIds = (keys) => (run === 1 || run === 3 ? down('Vectorize')() : deleteByIds(keys))
      await app.call('/api/uploads/u1', {}, ADMIN_KEY, 'DELETE')
      await app.deliver(Infinity, () => void run++)
      expect(run).toBeGreaterThan(3)
      expect((await app.call('/api/admin/deletions', undefined, ADMIN_KEY)).body, `round ${round}`).toMatchObject({ finished: true, conversations_left: 0 })
    }
  })
})
