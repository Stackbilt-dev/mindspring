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
    appendChild() {}, focus() {}, remove() {},
  })
  const byId = (id) => elements.get(id) ?? elements.set(id, element()).get(id)
  const requests = []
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
      requests.push(JSON.parse(init.body))
      const { status, body } = replies.shift()
      return { ok: status < 400, status, json: async () => body }
    },
    setTimeout: () => 0,
    console,
  })
  ready()
  window._msNavigate('chat')

  return {
    requests,
    html: () => byId('app-main').innerHTML,
    async ask(question) {
      byId('chat-input').value = question
      byId('chat-send').listeners.click()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}

const sources = [{ id: 'c1', title: 'Garden plans', score: 0.8 }]
const ok = (answer) => ({ status: 200, body: { answer, sources } })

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

  it('sends earlier answers as history, but not errors', async () => {
    const page = openChat([ok('Tomatoes.'), { status: 502, body: { error: 'Busy.', sources } }, ok('Yes.')])
    await page.ask('What did I plan?')
    await page.ask('Anything else?')
    await page.ask('Are you sure?')
    expect(page.requests[2].history).toEqual([
      { role: 'user', content: 'What did I plan?' },
      { role: 'assistant', content: 'Tomatoes.' },
      { role: 'user', content: 'Anything else?' },
    ])
  })

  it('does not name a fixed model', () => {
    expect(openChat([]).html()).not.toMatch(/deepseek/i)
  })
})
