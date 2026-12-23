import { describe, expect, it } from 'vitest'
import upgrading from '../../../docs/UPGRADING.md?raw'
import { sha256Hex } from '../hash'
import { deployment } from './deployment'
import { ADMIN_KEY } from './fake-env'

const seconds = (date: string) => Date.parse(date) / 1000
/** A Claude conversation with one exchange for each date, which is null when the export has none. */
const claude = (dates: Array<string | null>, created: string | null = '2026-01-01T00:00:00Z', updated = '2026-06-01T00:00:00Z') => ({
  uuid: 'a',
  name: 'Chat',
  ...(created ? { created_at: created } : {}),
  updated_at: updated,
  chat_messages: dates.flatMap((date, n) => [
    { uuid: `q${n}`, sender: 'human', text: `Question ${n}?`, ...(date ? { created_at: date } : {}) },
    { uuid: `a${n}`, sender: 'assistant', text: `Answer ${n}.` },
  ]),
})
const metadata = (app: ReturnType<typeof deployment>) => [...app.conversationMetadata].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)

/** Filters on these need a metadata index, which tools/setup.mjs creates. */
describe('what Vectorize can filter conversations by', () => {
  it('is the date of the passage, not of the conversation, and the source', async () => {
    const app = deployment()
    await app.upload([claude(['2026-01-01T10:00:00Z', '2026-05-02T10:00:00Z'])])
    expect(metadata(app)).toEqual([
      { create_time: seconds('2026-01-01T10:00:00Z'), source: 'claude' },
      { create_time: seconds('2026-05-02T10:00:00Z'), source: 'claude' },
    ])
  })

  it('knows ChatGPT too, also when only the reply has a date', async () => {
    const app = deployment()
    const message = (role: string, text: string, create_time: number | null) => ({ message: { id: role, author: { role }, content: { parts: [text] }, create_time } })
    await app.upload([{ id: 'g', title: 'G', create_time: 1000, update_time: 3000, mapping: { q: message('user', 'Question?', null), a: message('assistant', 'Answer.', 2000) } }])
    expect(metadata(app)).toEqual([{ create_time: 2000, source: 'gpt' }])
  })

  it('has the date of the question in every part of a long exchange', async () => {
    const app = deployment()
    const long = claude(['2026-05-02T10:00:00Z'])
    long.chat_messages[1].text = 'An answer without a date. '.repeat(200)
    await app.upload([long])
    const dates = metadata(app).map((value) => value.create_time)
    expect(dates.length).toBeGreaterThan(2)
    expect(new Set(dates)).toEqual(new Set([seconds('2026-05-02T10:00:00Z')]))
  })

  it('has the date of the conversation when the passage has none, and none when nothing is known', async () => {
    const app = deployment()
    await app.upload([claude([null])])
    expect(metadata(app)).toEqual([{ create_time: seconds('2026-01-01T00:00:00Z'), source: 'claude' }])

    const undated = deployment()
    await undated.upload([claude([null], null)])
    expect(metadata(undated)).toEqual([{ source: 'claude' }])
    // Browsing still needs a date to sort by.
    expect(undated.all('SELECT create_time FROM conversations')[0].create_time).toBeGreaterThan(seconds('2026-01-01T00:00:00Z'))
  })

  it('follows a newer export that has another date for the same text', async () => {
    const app = deployment()
    await app.upload([claude(['2026-01-01T10:00:00Z', '2026-05-02T10:00:00Z'])])
    app.embedded.length = 0
    await app.upload([claude(['2026-01-01T10:00:00Z', '2026-05-03T10:00:00Z'], undefined, '2026-06-02T00:00:00Z')])
    expect(metadata(app).map((value) => value.create_time)).toEqual([seconds('2026-01-01T10:00:00Z'), seconds('2026-05-03T10:00:00Z')])
    expect(app.embedded).toHaveLength(1)
  })

  it.each([['2026-01-01T00:00:00Z'], [null]])('follows a newer export in which only the date of the conversation changed, from %s', async (before) => {
    const app = deployment()
    await app.upload([claude([null], before)])
    await app.upload([claude([null], '2026-03-01T00:00:00Z')])
    expect(metadata(app)).toEqual([{ create_time: seconds('2026-03-01T00:00:00Z'), source: 'claude' }])
    expect(app.all('SELECT create_time FROM conversations')).toEqual([{ create_time: seconds('2026-03-01T00:00:00Z') }])
  })

  it('still knows a conversation without an ID when its date changed', async () => {
    const app = deployment()
    for (const date of ['2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z']) await app.upload([{ ...claude([null], date), uuid: undefined }])
    expect(app.all('SELECT id FROM conversations')).toHaveLength(1)
    // From the content alone. With INDEX_VERSION in it, raising that would store a second copy.
    const content = ['Chat', [['q0', 'user', 'Question 0?', null], ['a0', 'assistant', 'Answer 0.', null]]]
    const hash = (await sha256Hex(JSON.stringify(content))).slice(0, 32)
    expect(app.all('SELECT id FROM conversations')).toEqual([{ id: `content-${hash}` }])
  })

  it('can be repaired with the commands in UPGRADING.md, without losing anything', async () => {
    const app = deployment()
    await app.upload([claude(['2026-01-01T10:00:00Z', '2026-05-02T10:00:00Z']), { ...claude([null]), uuid: 'b' }])
    // Its file is gone, so only this record from before v0.5 has it.
    app.kv.set('conv:old', JSON.stringify({ id: 'old', title: 'Old', text: 'human: hello', create_time: 1, update_time: 1, source: 'claude', upload_id: 'gone' }))
    const reindex = async () => {
      await app.call('/api/admin/reindex', {}, ADMIN_KEY)
      await app.deliver()
    }
    await reindex()
    const [before, stored] = [metadata(app), app.state()]
    expect(before).toHaveLength(4)

    // As if these were stored before the metadata indexes existed: only a new upsert helps.
    app.conversationMetadata.clear()
    await reindex()
    expect(metadata(app)).toEqual([])
    const [, sql] = /d1 execute DB --remote --command "([^"]+)"/.exec(upgrading)!
    sql.split(';').forEach((statement) => app.all(statement))
    await reindex()
    expect(metadata(app)).toEqual(before)
    expect(app.state()).toEqual(stored)
  })
})
