import { describe, expect, it } from 'vitest'
import { openChat } from './open-app.mjs'

/** Text that adds an element or an attribute wherever it is not escaped, also inside the formatting of an answer. */
const HOSTILE = [
  `"><img src=x onerror=alert(1)><script>alert(1)</script>`,
  `x" onmouseover="alert(1)" y="`,
  `**<img src=x onerror=alert(1)>** \`<svg onload=alert(1)>\` [a](javascript:alert(1))`,
  `<img src=x onerror=alert(1)><think><img src=x onerror=alert(1)></think>`,
  `</think><img src=x onerror=alert(1)>`,
  `&lt;img src=x onerror=alert(1)&gt;`,
]
/** The same text without any character that means something in HTML. The chat page folds <think> blocks, so they stay. */
const harmless = (text) => text.replace(/<\/?think>|[<>"'&]/g, (match) => (match.length > 1 ? match : 'q'))

/** The names of all elements and of their attributes, in order. */
const structure = (html) =>
  [...html.matchAll(/<(\/?[a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)].map(
    ([, name, attributes]) => `${name} ${[...attributes.replace(/"[^"]*"|'[^']*'/g, '=').matchAll(/[^\s=/]+/g)].join(' ')}`
  )

/** One page per place that shows something from the API. Every value in a reply is `text`. */
const pages = {
  async search(text) {
    const result = { id: text, title: text, text, source: text, score: text, position: text, create_time: text }
    const page = openChat([{ status: 200, body: { results: [result], incomplete: text } }])
    await page.search(text)
    const results = page.results()
    page.go('settings')
    page.go('search') // Fills in the last query again
    return results + page.html()
  },
  async 'a failed search'(text) {
    const page = openChat([{ status: 502, body: { error: text } }])
    await page.search('x')
    return page.results()
  },
  async 'the import notice'(text) {
    const views = []
    for (const phase of ['not_started', 'files', 'records', 'finished', text]) {
      const files = { pending: text, imported: text, partial: text, no_conversations: text, failed: 1 }
      views.push(await openChat([], '', { status: 200, body: { phase, files, problem: text, copied_records: text } }).reindex())
    }
    views.push(await openChat([], '', { status: 500, body: { error: text } }).reindex())
    return views.join('')
  },
  async conversation(text) {
    const similar = { id: text, title: text, text, source: text, score: text, position: text }
    const page = openChat([{ status: 200, body: { results: [similar], incomplete: text } }])
    page.open({ id: text, title: text, source: text, create_time: text, position: text, messages: [{ position: text, role: text, text }] })
    await new Promise((resolve) => setImmediate(resolve))
    return page.html() + page.element('similar-list').innerHTML
  },
  async 'a failed list of similar conversations'(text) {
    const page = openChat([{ status: 500, body: { error: text } }])
    return page.similar()
  },
  async chat(text) {
    const source = { id: text, title: text, score: text, position: text }
    const page = openChat([{ status: 200, body: { answer: text, sources: [source], incomplete: text } }])
    await page.ask(text)
    return page.html()
  },
  async 'a failed answer'(text) {
    const page = openChat([{ status: 502, body: { error: text, code: text, sources: [{ id: text, title: text, score: text }] } }])
    await page.ask(text)
    return page.html() + page.messages()
  },
  async upload(text) {
    const views = []
    for (const status of ['processing', 'completed', 'failed', text]) {
      const skipped = { conversations: { [text]: text }, messages: { [text]: text }, examples: [text] }
      const counts = { totalConversations: text, processedConversations: text, indexedConversations: text }
      const page = openChat([{ status: 200, body: { status: 'processing', uploadId: text } }, { status: 200, body: { status, errorMessage: text, skipped, ...counts } }])
      await page.upload(`${text}.json`)
      views.push(page.html() + page.messages())
    }
    return views.join('')
  },
  async 'a failed upload'(text) {
    const page = openChat([{ status: 400, body: { error: text } }])
    await page.upload(`${text}.json`)
    return page.html() + page.messages()
  },
  async settings(text) {
    const page = openChat([{ status: 200, body: { checks: { [text]: text } } }, { status: 200, body: { description: { vectorCount: text } } }], '', undefined, text)
    page.go('settings')
    await new Promise((resolve) => setImmediate(resolve))
    return page.html() + page.element('health-status').innerHTML
  },
  async 'settings without a connection'(text) {
    const page = openChat([{ status: 500, body: { error: text } }])
    page.go('settings')
    await new Promise((resolve) => setImmediate(resolve))
    return page.element('health-status').innerHTML
  },
}

describe('text from a conversation, a file name or the API never becomes HTML', () => {
  it.each(Object.keys(pages))('%s', async (name) => {
    for (const text of HOSTILE) {
      const [shown, expected] = [await pages[name](text), await pages[name](harmless(text))]
      expect(structure(shown)).toEqual(structure(expected))
    }
  })

  it.each(Object.keys(pages))('%s does show the text', async (name) => {
    expect(await pages[name]('Marker7')).toContain('Marker7')
  })

  it('notices an element and an attribute that were added', () => {
    expect(structure('<p class="a">x</p>')).toEqual(['p class', '/p '])
    expect(structure('<p class="a" onclick="b"><img src=x></p>')).toEqual(['p class onclick', 'img src x', '/p '])
  })
})
