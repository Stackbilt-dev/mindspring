import { crc32, deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { openChat, openZipReader, source } from './open-app.mjs'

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
    const sum = crc32(Buffer.from(text))
    const local = Buffer.concat([
      // The sizes are 0, as in an archive that was written as a stream. The local extra field differs from the other one.
      numbers([4, 0x04034b50], [2, 20], [2, flags | 8], [2, method], [4, 0], [4, 0], [4, 0], [4, 0], [2, name.length], [2, 5]), name, Buffer.alloc(5),
    ])
    const extra = zip64 ? numbers([2, 0x7777], [2, 3], [3, 0], [2, 1], [2, 24], [8, size], [8, data.length], [8, offset]) : Buffer.alloc(0)
    const field = (n) => (zip64 ? 0xffffffff : n)
    add(directory, numbers([4, 0x02014b50], [2, 20], [2, 20], [2, flags | 8], [2, method], [4, 0], [4, sum], [4, field(data.length)], [4, field(size)],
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

  it('sorts numbers of different lengths', async () => {
    const found = await openExport(file(zip({ 'conversations-10.json': '[]', 'conversations-9.json': '[]' })))
    expect(found.map(({ name }) => name)).toEqual(['conversations-9.json', 'conversations-10.json'])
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
    // Not packed, so only the checksum shows it
    const changed = zip({ 'conversations.json': '["the text"]' }, { method: 0 })
    await all(changed)
    changed[changed.indexOf('text')] ^= 1
    await expect(all(changed)).rejects.toThrow('damaged')
    await expect((async () => { for await (const part of readParts({ size: 5, stream: () => new Blob(['1234']).stream() }, 10)) void part })()).rejects.toThrow('damaged')
  })

  it('says that it is damaged, whichever byte is wrong', async () => {
    const good = zip({ 'a.txt': 'x', 'conversations.json': '[1, 2, 3]' }, { zip64: true })
    const wrong = new Set()
    for (let at = 0; at < good.length; at++) {
      const bad = Buffer.from(good)
      bad[at] ^= 0xff
      try {
        for (const source of await openExport(file(bad))) {
          let text = ''
          for await (const part of readParts(source, 1000)) text += await part.text()
          if (text !== '[1, 2, 3]') wrong.add(text)
        }
      } catch (err) {
        if (!/damaged|password|cannot read/.test(err.message)) wrong.add(err.message)
      }
    }
    expect([...wrong]).toEqual([])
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
    expect(page.sent.map(({ key }) => key)).toEqual(['Bearer k', 'Bearer k'])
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

  it('waits and goes on when the server takes no more requests for now', async () => {
    let refusals = 2
    const page = openChat((url) => (url.endsWith('/simple') && page.sent.at(-1).name === 'b.json' && refusals-- > 0 ? { status: 429, body: { error: 'Rate limit exceeded', retryAfter: 42 } } : api(url)))
    await page.choose(file('[1]', 'a.json'), file('[2]', 'b.json'), file('[3]', 'c.json'))
    expect(page.html()).toContain('Paused')
    expect(page.waits).toContain(42_000)
    for (let i = 0; i < 6; i++) await page.passTime()
    expect(page.sent.map(({ name }) => name)).toEqual(['a.json', 'b.json', 'b.json', 'b.json', 'c.json'])
    expect(page.html().match(/Indexed 1 conversations/g)).toHaveLength(3)
    expect(page.html()).not.toMatch(/Failed|Paused/)
  })

  it('asks for the progress of one file at a time, and of each in turn', async () => {
    let id = 0
    const page = openChat((url) => (url.endsWith('/status') ? { status: 200, body: { status: 'processing', processedConversations: 1 } } : { status: 200, body: { uploadId: `u${++id}` } }))
    await page.choose(...['a', 'b', 'c'].map((name) => file('[]', `${name}.json`)))
    page.urls.length = page.waits.length = 0
    for (let i = 0; i < 4; i++) await page.passTime()
    expect(page.urls.map((url) => url.split('/').at(-2))).toEqual(['u1', 'u2', 'u3', 'u1'])
    expect(page.waits.filter((wait) => wait === 2000)).toHaveLength(4) // The other ones are of messages on the page
  })

  it('leaves the page alone that is open while files are uploaded and imported', async () => {
    const page = openChat((url) => (url.endsWith('/status') ? { status: 200, body: { status: 'processing', processedConversations: 1 } } : url.includes('/similar') ? { status: 200, body: { results: [] } } : api(url)))
    const pages = { chat: undefined, settings: undefined, detail: { id: 'c1', title: 'T', position: 0, messages: [{ position: 0, role: 'user', text: 'Hi' }] } }
    for (const [name, data] of Object.entries(pages)) {
      page.go('upload')
      page.drop(file('[1]', 'a.json'), file('[2]', 'b.json'))
      page.go(name, data)
      const main = page.element('app-main')
      main.innerHTML += '<!-- what the user typed -->'
      const before = page.scrolled.length
      await new Promise((resolve) => setTimeout(resolve, 50))
      for (let i = 0; i < 4; i++) await page.passTime()
      expect(main.innerHTML, name).toContain('what the user typed')
      expect(page.scrolled.length, name).toBe(before)
    }
    expect(page.urls.filter((url) => url.endsWith('/status')).length).toBeGreaterThan(5)
    page.go('upload')
    expect(page.html()).toMatch(/Processing\.\.\. \d conversations/)
  })

  it('asks again after a while when it could not get the progress, and stops when all is done', async () => {
    let fails = true
    const page = openChat((url) => (url.endsWith('/status') && fails ? { status: 500, body: { error: 'x' } } : api(url)))
    await page.choose(file('[]', 'a.json'))
    await page.passTime()
    expect(page.waits.at(-1)).toBe(10_000)
    fails = false
    await page.passTime()
    const asked = page.urls.length
    for (let i = 0; i < 3; i++) await page.passTime()
    expect(page.urls.length).toBe(asked)
    expect(page.messages()).toContain('a.json: Indexed 1 conversations')
  })

  it('says so when it will never get the progress, and goes on with the others', async () => {
    for (const status of [401, 403, 404]) {
      const page = openChat((url) => (url.endsWith('/status') ? { status, body: { error: 'No <such> upload' } } : api(url)))
      await page.choose(file('[]', 'a.json'), file('[]', 'b.json'))
      for (let i = 0; i < 6; i++) await page.passTime()
      expect(page.urls.filter((url) => url.endsWith('/status'))).toHaveLength(2)
      expect(page.html().match(/Progress unknown: No &lt;such&gt; upload/g)).toHaveLength(2)
    }
  })

  it('uploads a file with a name in another script, and takes more files afterwards', async () => {
    const page = openChat(api)
    await page.upload(file('[1]', '对话.json'))
    expect(page.sent[0].name).toBe('__.json')
    expect(page.html()).toContain('对话.json')
    await page.upload(file('[2]', 'b.json'))
    expect(page.sent).toHaveLength(2)
  })

  it('takes files that are dropped, and no others until those are uploaded', async () => {
    const page = openChat(api)
    page.go('upload')
    expect(page.html()).toMatch(/<input[^>]* multiple /)
    page.drop(file('[1]', 'a.json'), file('[2]', 'b.json'))
    page.drop(file('[3]', 'c.json'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(page.sent.map(({ name }) => name)).toEqual(['a.json', 'b.json'])
  })

  it('says that the text of files attached in Claude is uploaded', () => {
    const page = openChat(api)
    page.go('upload')
    expect(page.html()).toContain('the text of documents you attached')
  })

  it('says what to do with a list of links from Claude', async () => {
    const page = openChat(api)
    await page.upload(file('{}', 'manifest.json'))
    expect(page.sent).toEqual([])
    expect(page.html()).toContain('links to your export')
  })

  it('numbers the parts of a large file', async () => {
    const size = 'const CHUNK_SIZE  = 50 * 1024 * 1024;'
    expect(source).toContain(size)
    const page = openChat(api, '', undefined, '', (code) => code.replace(size, 'const CHUNK_SIZE = 2 * 1024 * 1024;'))
    const text = '[' + ' '.repeat(5 * 1024 * 1024) + '1]'
    await page.upload(file(text, 'conversations.json'))
    expect(page.sent.map(({ url, text }) => [url.match(/partNumber=(\d+)/)[1], text.length])).toEqual([['1', 2097152], ['2', 2097152], ['3', text.length - 2 * 2097152]])
    expect(page.sent.map((part) => part.text).join('') === text).toBe(true)
    expect(page.requests.at(4).parts).toEqual([1, 2, 3].map((n) => ({ partNumber: n, etag: `e${n}` })))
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
