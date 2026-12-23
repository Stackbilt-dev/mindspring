import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { openChat, openZipReader } from './open-app.mjs'

const { openExport, readParts } = openZipReader()

/** A .zip with the given files. `zip64` writes sizes and places as an archive over 4 GB has them. */
function zip(files, { zip64 = false, comment = '', flags = 0, method = 8 } = {}) {
  const parts = []
  const directory = []
  let offset = 0
  const add = (list, ...buffers) => buffers.forEach((b) => list.push(b))
  const numbers = (...pairs) => Buffer.concat(pairs.map(([bytes, n]) => {
    const b = Buffer.alloc(bytes)
    if (bytes === 8) b.writeBigUInt64LE(BigInt(n))
    else b.writeUIntLE(n, 0, bytes)
    return b
  }))
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path)
    const data = method === 8 ? deflateRawSync(Buffer.from(text)) : Buffer.from(text)
    const size = Buffer.byteLength(text)
    const local = Buffer.concat([
      // The sizes are 0, as in an archive that was written as a stream. The local extra field differs from the other one.
      numbers([4, 0x04034b50], [2, 20], [2, flags | 8], [2, method], [4, 0], [4, 0], [4, 0], [4, 0], [2, name.length], [2, 5]), name, Buffer.alloc(5),
    ])
    const extra = zip64 ? numbers([2, 0x7777], [2, 3], [3, 0], [2, 1], [2, 24], [8, size], [8, data.length], [8, offset]) : Buffer.alloc(0)
    const field = (n) => (zip64 ? 0xffffffff : n)
    add(directory, numbers([4, 0x02014b50], [2, 20], [2, 20], [2, flags | 8], [2, method], [4, 0], [4, 0], [4, field(data.length)], [4, field(size)],
      [2, name.length], [2, extra.length], [2, 3], [2, 0], [2, 0], [4, 0], [4, field(offset)]), name, extra, Buffer.from('abc'))
    add(parts, local, data)
    offset += local.length + data.length
  }
  const list = Buffer.concat(directory)
  const count = Object.keys(files).length
  const end64 = zip64
    ? Buffer.concat([
        numbers([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, list.length], [8, offset]),
        numbers([4, 0x07064b50], [4, 0], [8, offset + list.length], [4, 1]),
      ])
    : Buffer.alloc(0)
  const field = (n) => (zip64 ? 0xffffffff : n)
  const end = numbers([4, 0x06054b50], [2, 0], [2, 0], [2, count], [2, count], [4, field(list.length)], [4, field(offset)], [2, comment.length])
  return Buffer.concat([...parts, list, end64, end, Buffer.from(comment)])
}

const file = (content, name = 'export.zip') => new File([content], name)
const texts = async (found) => Promise.all(found.map(async (entry) => [entry.name, await new Response(entry.stream()).text()]))

describe('the conversations in an export .zip', () => {
  const chatgpt = {
    'chat.html': '<html>',
    'conversations-010.json': '[10]',
    'conversations-002.json': '[2]',
    'shared_conversations.json': '[]',
    'file-abc.png': 'PNG',
    '__MACOSX/conversations.json': 'junk',
  }

  it('finds numbered files in order, and nothing else', async () => {
    expect(await texts(await openExport(file(zip(chatgpt))))).toEqual([['conversations-002.json', '[2]'], ['conversations-010.json', '[10]']])
  })

  it('finds a file in a folder', async () => {
    expect(await texts(await openExport(file(zip({ 'personal/conversations/conversations.json': '["é"]', 'users.json': '[]' }))))).toEqual([['conversations.json', '["é"]']])
  })

  it('reads the forms a .zip can have', async () => {
    for (const options of [{ zip64: true }, { method: 0 }, { comment: 'PK\x05\x06 and more, as long as an end record' }]) {
      const [entry] = await openExport(file(zip({ 'a.txt': 'x', 'conversations.json': '[1]' }, options)))
      expect(await texts([entry]), JSON.stringify(options)).toEqual([['conversations.json', '[1]']])
      expect(entry.size).toBe(3)
    }
  })

  it('says why it cannot read one', async () => {
    const good = zip({ 'conversations.json': JSON.stringify(Array.from({ length: 500 }, (_, n) => n * 7919)) })
    await expect(openExport(file(zip(chatgpt, { flags: 1 })))).rejects.toThrow('password')
    await expect(openExport(file(zip(chatgpt, { method: 9 })))).rejects.toThrow('cannot read')
    await expect(openExport(file(''))).rejects.toThrow('damaged')
    await expect(openExport(file('not a zip, only named like one'))).rejects.toThrow('damaged')
    for (const cut of [10, 60, good.length - 200]) await expect(openExport(file(good.subarray(0, good.length - cut))), String(cut)).rejects.toThrow('damaged')
    await expect(openExport(file(good.subarray(50)))).rejects.toThrow('damaged')
  })

  it('does not pass on damaged content as if it were complete', async () => {
    const bad = zip({ 'conversations.json': 'x'.repeat(10) + 'abcdefgh'.repeat(9) })
    const all = async (content) => {
      const [source] = await openExport(file(content))
      for await (const part of readParts(source, 1000)) void part
    }
    await all(bad)
    bad[60] ^= 0xff
    await expect(all(bad)).rejects.toThrow('damaged')
    await expect((async () => { for await (const part of readParts({ size: 5, stream: () => new Blob(['1234']).stream() }, 10)) void part })()).rejects.toThrow('damaged')
  })

  it('makes parts of exactly the size that R2 needs, except the last', async () => {
    for (const [length, sizes] of [[250, [100, 100, 50]], [200, [100, 100]], [0, []]]) {
      const text = Array.from({ length }, (_, n) => String(n % 10)).join('')
      const parts = []
      for await (const part of readParts({ size: length, stream: () => new Blob([text.slice(0, 33), text.slice(33)]).stream() }, 100)) parts.push(await part.text())
      expect(parts.map((part) => part.length)).toEqual(sizes)
      expect(parts.join('')).toBe(text)
    }
  })
})

describe('uploading', () => {
  const api = (url) =>
    url.endsWith('/status') ? { status: 200, body: { status: 'completed', totalConversations: 1, indexedConversations: 1, fileName: 'x.json' } }
    : url.includes('/part?') ? { status: 200, body: { etag: `e${url.match(/partNumber=(\d+)/)[1]}` } }
    : { status: 200, body: { uploadId: 'u', multipartUploadId: 'm' } }

  it('sends each conversations file of a .zip, and nothing else', async () => {
    const page = openChat(api)
    await page.upload(file(zip({ 'conversations-000.json': '[0]', 'photo.png': 'PNG', 'conversations-001.json': '[1]' })))
    expect(page.sent.map(({ name, text }) => [name, text])).toEqual([['conversations-000.json', '[0]'], ['conversations-001.json', '[1]']])
    expect(page.html()).toContain('export.zip: conversations-001.json')
    expect(page.html().match(/Indexed 1 conversations/g)).toHaveLength(2)
  })

  it('takes several files, and goes on after one that fails', async () => {
    const page = openChat((url) => (url.endsWith('/simple') && page.sent.at(-1).name === 'b.json' ? { status: 400, body: { error: 'No <b>' } } : api(url)))
    await page.upload(file('[1]', 'a.json'), file('[2]', 'b.json'), file('hello', 'c.txt'), file('no zip', 'd.zip'), file(zip({ 'x.txt': '' }), 'e.zip'), file('[3]', 'F.JSON'))
    expect(page.sent.map(({ name }) => name)).toEqual(['a.json', 'b.json', 'F.JSON'])
    const html = page.html()
    expect(html).toContain('Failed: No &lt;b&gt;')
    expect(html).toContain('Not a .zip or .json file')
    expect(html).toContain('damaged or incomplete')
    expect(html).toContain('no conversations.json in this .zip')
    expect(html.match(/Indexed 1 conversations/g)).toHaveLength(2)
  })

  it('sends a large file in parts, and then completes it', async () => {
    const page = openChat(api)
    const text = '[' + ' '.repeat(5 * 1024 * 1024) + ']'
    await page.upload(file(zip({ 'conversations.json': text })))
    expect(page.requests[0]).toEqual({ fileName: 'conversations.json', fileSize: text.length })
    expect(page.sent).toHaveLength(1)
    expect(page.sent[0].text === text).toBe(true)
    expect(page.urls[2]).toMatch(/\/api\/uploads\/u\/complete$/)
    expect(page.requests[2]).toEqual({ multipartUploadId: 'm', parts: [{ partNumber: 1, etag: 'e1' }] })
  })
})
