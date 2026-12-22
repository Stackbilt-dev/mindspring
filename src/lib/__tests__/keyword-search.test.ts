import { describe, expect, it } from 'vitest'
import { d1 } from '../../../tests/d1.mjs'
import { searchWords } from '../keyword-search'

/** One conversation per list of messages, with the list's index as its key. */
function library(conversations: string[][]) {
  const db = d1()
  const conversation = db.sqlite.prepare(
    `INSERT INTO conversations (key, id, title, source, create_time, update_time, content_hash, upload_id, uploaded_at) VALUES (?1, ?1, 'T', 'gpt', 1, 1, 'h', 'u', 1)`
  )
  const message = db.sqlite.prepare(`INSERT INTO messages (conversation_key, position, part, id, role, text) VALUES (?, ?, 0, 'm', 'user', ?)`)
  conversations.forEach((texts, key) => {
    conversation.all(String(key))
    texts.forEach((text, position) => message.all(String(key), position, text))
  })
  return db
}
const words = (count: number, seed: string) => Array.from({ length: count }, (_, n) => `${seed}${n}`)
const keys = async (...args: Parameters<typeof searchWords>) => (await searchWords(...args)).matches.map((m) => m.key)

describe('searchWords', () => {
  it.each([1, 2, 10, 16, 17, 48, 49, 64, 90])('finds a message by its own %i words, with two of them changed', async (count) => {
    const text = words(count, 'token')
    const db = library([[text.join(' ')], ...words(50, 'other').map((word) => [`${word} unrelated`])])
    const query = count > 6 ? ['changed', ...text.slice(2), 'altered'] : text
    expect(await keys(query.join(' '), db)).toEqual(['0'])
  })

  it('agrees with a plain count of the weights on random messages and queries', async () => {
    let seed = 7
    const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max
    // Word n is about n times rarer than word 0.
    const pick = (length: number) => Array.from({ length }, () => `w${Math.floor(400 ** (random(1000) / 1000))}`)
    const texts = Array.from({ length: 90 }, () => pick(1 + random(60)))
    const db = library(texts.map((text) => [text.join(' ')]))
    const sets = texts.map((text) => new Set(text))
    let matched = 0
    for (let n = 0; n < 200; n++) {
      const query = [...new Set([...pick(1 + random(40)), ...(n % 3 ? [] : texts[random(90)])])].slice(0, 64)
      const weights = new Map(query.map((word) => {
        const count = sets.filter((set) => set.has(word)).length
        return [word, Math.log(1 + (sets.length - count + 0.5) / (count + 0.5))]
      }))
      const sum = (list: string[]) => list.reduce((total, word) => total + weights.get(word)!, 0)
      const expected = sets.flatMap((set, key) => (sum(query.filter((word) => set.has(word))) >= sum(query) * 0.33 ? [String(key)] : []))
      expect((await keys(query.join(' '), db)).sort()).toEqual(expected.sort())
      matched += expected.length
    }
    expect(matched).toBeGreaterThan(200)
  })

  it('is not confused by emoji', async () => {
    const db = library([...words(20, 'n').map((word) => [`pasta ${word}`]), ...words(80, 'm').map((word) => [word])])
    for (const query of ['pasta', '❤️ pasta', '⚠️ pasta', 'pasta ✅ ❤️ 🍝']) expect(await keys(query, db)).toHaveLength(20)
    expect(await keys('❤️', db)).toEqual([])
  })

  it('uses the first 64 different words', async () => {
    const db = library([['early'], ['late']])
    const padding = words(62, 'x').join(' ')
    const { weights } = await searchWords(`early ${padding} last late`, db)
    expect([weights.size, weights.has('last'), weights.has('late')]).toEqual([64, true, false])
  })

  it('ignores the most common words of a query that would take too long, not the rare ones', async () => {
    const db = library([['the zyzzyva'], ...words(30, 'n').map((word) => [`the ${word}`])])
    expect(await keys('the zyzzyva', db, 10)).toEqual(['0'])
    expect(await keys('the', db, 10)).toHaveLength(31)
    const halves = library([...words(10, 'n').map((word) => [`left ${word}`]), ...words(11, 'm').map((word) => [`right ${word}`])])
    expect(await keys('left right', halves, 21)).toHaveLength(21)
    expect(await keys('left right', halves, 20)).toHaveLength(10)
  })

  it('puts the message that says it most briefly first', async () => {
    const db = library([[`zyzzyva ${words(300, 'x').join(' ')}`], [`zyzzyva ${words(30, 'y').join(' ')}`], ['zyzzyva']])
    expect(await keys('zyzzyva', db)).toEqual(['2', '1', '0'])
  })
})
