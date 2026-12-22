import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../frontend/app.js', import.meta.url), 'utf8')

/** Runs the real frontend/app.js against a minimal DOM and a scripted fetch. */
function openChat(replies) {
  const elements = new Map()
  const element = () => ({
    innerHTML: '', value: '', style: {}, dataset: {}, listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { this.listeners[type] = fn },
    appendChild() {}, focus() {}, remove() {}, querySelectorAll: () => [],
  })
  const byId = (id) => elements.get(id) ?? elements.set(id, element()).get(id)
  const requests = []
  const timers = []
  const window = {}
  let ready

  vm.runInNewContext(source, {
    window,
    localStorage: { getItem: (key) => (key === 'ms_api_key' ? 'k' : ''), setItem() {} },
    document: {
      getElementById: byId, querySelectorAll: () => [], querySelector: () => element(),
      createElement: element, body: element(),
      addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready = fn },
    },
    fetch: async (_url, init) => {
      requests.push(typeof init.body === 'string' && JSON.parse(init.body))
      const { status, body } = await replies.shift()
      return { ok: status < 400, status, json: async () => body }
    },
    setTimeout: (fn) => timers.push(fn),
    clearTimeout() {},
    console,
  })
  ready()
  window._msNavigate('chat')

  return {
    requests,
    html: () => byId('app-main').innerHTML,
    results: () => byId('search-results').innerHTML,
    /** Opens a conversation and returns its "similar" list. */
    async similar() {
      window._msNavigate('detail', { id: 'c1', title: 'T', text: 'x' })
      await new Promise((resolve) => setImmediate(resolve))
      return byId('similar-list').innerHTML
    },
    async search(query) {
      window._msNavigate('search')
      byId('search-input').value = query
      byId('search-input').listeners.keydown({ key: 'Enter' })
      await new Promise((resolve) => setImmediate(resolve))
    },
    /** Uploads a file, then polls its status once. */
    async upload() {
      window._msNavigate('upload')
      byId('upload-input').files = [{ name: 'conversations.json', size: 10 }]
      byId('upload-input').listeners.change()
      await new Promise((resolve) => setImmediate(resolve))
      timers.splice(0).forEach((fn) => fn())
      await new Promise((resolve) => setImmediate(resolve))
    },
    open: (conversation) => window._msNavigate('detail', conversation),
    async ask(question) {
      byId('chat-input').value = question
      byId('chat-send').listeners.click()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}

const sources = [{ id: 'c1', title: 'Garden plans', score: 0.8 }]
const ok = (answer) => ({ status: 200, body: { answer, sources } })

describe('search page', () => {
  const found = (incomplete, results) => ({ status: 200, body: { results, incomplete } })
  const garden = { id: 'c1', title: 'Garden plans', text: 'Tomatoes', score: 0.8 }

  it('replaces earlier results with the error when a search fails', async () => {
    const page = openChat([found(false, [garden]), { status: 502, body: { error: 'Search <failed>.' } }])
    await page.search('garden')
    expect(page.results()).toContain('Garden plans')
    await page.search('boats')
    expect(page.results()).not.toContain('Garden plans')
    expect(page.results()).toContain('Search &lt;failed&gt;.')
    expect(page.results()).not.toContain('No conversations matched')
  })

  it('ignores a slow reply to an earlier search', async () => {
    let fail
    const slow = new Promise((resolve) => { fail = () => resolve({ status: 502, body: { error: 'Old failure' } }) })
    const page = openChat([slow, found(false, [garden])])
    await page.search('boats')
    await page.search('garden')
    fail()
    await new Promise((resolve) => setImmediate(resolve))
    expect(page.results()).toContain('Garden plans')
    expect(page.results()).not.toContain('Old failure')
  })

  it('says when results may be missing', async () => {
    const page = openChat([found(true, [garden]), found(true, []), found(false, [])])
    await page.search('garden')
    expect(page.results()).toContain('may be missing')
    await page.search('boats')
    expect(page.results()).toContain('may be missing')
    expect(page.results()).not.toContain('No conversations matched')
    await page.search('trains')
    expect(page.results()).toContain('No conversations matched')
  })
})

describe('upload page', () => {
  const accepted = { status: 200, body: { status: 'processing', uploadId: 'u1' } }

  it('shows how many conversations were indexed and what was left out', async () => {
    const skipped = { conversations: { already_imported: 3 }, messages: { other_branch: 2, '<b>': 1 }, examples: [] }
    const page = openChat([
      accepted,
      { status: 200, body: { status: 'completed', totalConversations: 5, indexedConversations: 2, skipped } },
    ])
    await page.upload()
    expect(page.html()).toContain('Indexed 2 of 5 conversations')
    expect(page.html()).toContain('3 already imported, so not updated')
    expect(page.html()).toContain('2 on a branch you did not keep')
    expect(page.html()).not.toContain('<b>')
  })

  it('escapes the reason an import failed', async () => {
    const page = openChat([accepted, { status: 200, body: { status: 'failed', errorMessage: 'Bad <img src=x>' } }])
    await page.upload()
    expect(page.html()).toContain('Bad &lt;img src=x&gt;')
  })
})

describe('conversation page', () => {
  it('shows tool output as its own message', () => {
    const page = openChat([])
    page.open({ title: 'T', text: 'Title: T\n\nassistant: print(1)\ntool: 1\nTool: hammer' })
    expect(page.html().match(/message-role">\w+/g)).toEqual(['message-role">assistant', 'message-role">tool'])
  })
})

describe('chat page', () => {
  it('renders an answer that has no reasoning block', async () => {
    const page = openChat([ok('Plant **tomatoes**.')])
    await page.ask('What did I plan?')
    expect(page.html()).toContain('Plant <strong>tomatoes</strong>.')
    expect(page.html()).not.toContain('chat-think"')
    expect(page.html()).toContain('Garden plans')
  })

  it('still collapses a reasoning block when the model sends one', async () => {
    const page = openChat([ok('<think>hmm</think>Tomatoes.')])
    await page.ask('What did I plan?')
    expect(page.html()).toContain('<details class="chat-think">')
    expect(page.html()).toContain('Tomatoes.')
  })

  it('shows the error and the search results when the model fails', async () => {
    const page = openChat([{ status: 502, body: { error: 'Model gone.', code: 'model_retired', sources } }])
    await page.ask('What did I plan?')
    expect(page.html()).toContain('Model gone.')
    expect(page.html()).toContain('Garden plans')
  })

  it('sends earlier answers as history, but not failed exchanges', async () => {
    const page = openChat([ok('Tomatoes.'), { status: 502, body: { error: 'Busy.', sources } }, ok('Yes.')])
    await page.ask('What did I plan?')
    await page.ask('Anything else?')
    await page.ask('Are you sure?')
    expect(page.requests[2].history).toEqual([
      { role: 'user', content: 'What did I plan?' },
      { role: 'assistant', content: 'Tomatoes.' },
    ])
  })

  it('says when conversations may be missing from the sources', async () => {
    const page = openChat([{ status: 200, body: { answer: 'A.', sources, incomplete: true } }, ok('B.')])
    await page.ask('One?')
    await page.ask('Two?')
    expect(page.html().match(/may be missing/g)).toHaveLength(1)
  })

  it('does not name a fixed model', () => {
    expect(openChat([]).html()).not.toMatch(/deepseek/i)
  })
})

describe('similar conversations', () => {
  it('says when the search failed or may be incomplete', async () => {
    const failed = await openChat([{ status: 502, body: { error: 'Search <failed>.' } }]).similar()
    expect(failed).toContain('Search &lt;failed&gt;.')
    const incomplete = await openChat([{ status: 200, body: { results: [], incomplete: true } }]).similar()
    expect(incomplete).toContain('may be missing')
    const some = await openChat([{ status: 200, body: { results: [{ id: 'c2', title: 'B', text: '', score: 0.5 }], incomplete: true } }]).similar()
    expect(some).toContain('may be missing')
  })
})
