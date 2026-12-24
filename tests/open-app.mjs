import { readFileSync } from 'node:fs'
import vm from 'node:vm'

export const source = readFileSync(new URL('../frontend/app.js', import.meta.url), 'utf8')

/** Runs the real frontend/app.js against a minimal DOM and a scripted fetch. */
export function openChat(replies, hash = '', reindex = { status: 200, body: { phase: 'not_started', files: {}, problem: null } }, saved = '') {
  const elements = new Map()
  const element = (id) => ({
    scrollIntoView: () => scrolled.push(id), innerHTML: '', value: '', style: {}, dataset: {}, listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { this.listeners[type] = fn },
    appendChild() {}, focus() {}, remove() {}, querySelectorAll: () => [],
  })
  const byId = (id) => elements.get(id) ?? elements.set(id, element(id)).get(id)
  const cardsIn = (html) =>
    (cards.last = [...html.matchAll(/data-link="([^"]*)"/g)].map(([, link]) => ({ ...element(), dataset: { link } })))
  const requests = []
  const timers = []
  const listeners = {}
  const onDocument = {}
  const cards = {}
  const created = []
  const window = { addEventListener: (type, fn) => { listeners[type] = fn } }
  const location = { hash, pathname: '/', search: '' }
  const urls = []
  const scrolled = []
  let ready

  vm.runInNewContext(source, {
    window,
    location,
    history: { replaceState: () => { location.hash = '' } },
    localStorage: { getItem: (key) => (saved || (key === 'ms_api_key' ? 'k' : '')), setItem() {} },
    document: {
      getElementById: byId,
      querySelectorAll: (selector) => (selector === '.result-card' ? cardsIn(byId('search-results').innerHTML) : []), querySelector: () => element(),
      createElement: () => created[created.push(element()) - 1], body: element(),
      addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') ready = fn; else onDocument[type] = fn },
    },
    fetch: async (url, init) => {
      if (url.endsWith('/api/reindex')) return { ok: reindex.status < 400, status: reindex.status, json: async () => reindex.body }
      urls.push(url)
      requests.push(typeof init.body === 'string' && JSON.parse(init.body))
      const { status, body } = await (typeof replies === 'function' ? replies(url) : replies.shift())
      return { ok: status < 400, status, json: async () => body }
    },
    setTimeout: (fn) => timers.push(fn),
    clearTimeout() {},
    console,
  })
  ready()
  if (!hash) window._msNavigate('chat')

  return {
    requests,
    urls,
    scrolled,
    messages: () => created.map((e) => e.innerHTML).join(),
    async back() {
      byId('detail-back').listeners.click()
    },
    location,
    /** Follows a link in the page. */
    async follow(link) {
      location.hash = link
      listeners.hashchange()
      await new Promise((resolve) => setImmediate(resolve))
    },
    /** Clicks the first result card. The browser reports only a changed hash. */
    async clickCard() {
      const before = location.hash
      cards.last[0].listeners.click()
      if (location.hash !== before) listeners.hashchange()
      await new Promise((resolve) => setImmediate(resolve))
    },
    async clickSource(href, keys = {}) {
      const link = { getAttribute: () => href, closest: () => link }
      const before = location.hash
      onDocument.click({ target: link, preventDefault() {}, ...keys })
      if (location.hash !== before) listeners.hashchange()
      await new Promise((resolve) => setImmediate(resolve))
    },
    async saveKey(key) {
      byId('api-key-input').value = key
      byId('save-key-btn').listeners.click()
      await new Promise((resolve) => setImmediate(resolve))
    },
    go: (page) => window._msNavigate(page),
    html: () => byId('app-main').innerHTML,
    results: () => byId('search-results').innerHTML,
    element: byId,
    /** Opens the search page and returns what it says about importing stored files again. */
    async reindex() {
      window._msNavigate('search')
      await new Promise((resolve) => setImmediate(resolve))
      return byId('reindex-status').innerHTML
    },
    /** Opens a conversation and returns its "similar" list. */
    async similar() {
      window._msNavigate('detail', { id: 'c1', title: 'T', messages: [] })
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
    async upload(name = 'conversations.json') {
      window._msNavigate('upload')
      byId('upload-input').files = [{ name, size: 10 }]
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
