import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const read = (file) => readFileSync(new URL(`../frontend/${file}`, import.meta.url), 'utf8')
export const source = read('app.js')
const zipSource = read('export-zip.js')

/** The API of frontend/export-zip.js. */
export function openZipReader() {
  const window = {}
  vm.runInNewContext(zipSource, { window, Blob, DataView, DecompressionStream, TextDecoder, Uint8Array })
  return window.MindSpringExport
}

/** Runs the real frontend/app.js against a minimal DOM and a scripted fetch. */
export function openChat(replies, hash = '', reindex = { status: 200, body: { phase: 'not_started', files: {}, problem: null } }, saved = '', change = (code) => code) {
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
  const waits = []
  const listeners = {}
  const onDocument = {}
  const cards = {}
  const created = []
  const window = { addEventListener: (type, fn) => { listeners[type] = fn }, MindSpringExport: openZipReader() }
  const sent = []
  const location = { hash, pathname: '/', search: '' }
  const urls = []
  const scrolled = []
  let ready

  vm.runInNewContext(change(source), {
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
      if (init.body instanceof Blob) sent.push({ url, name: init.headers['X-File-Name'], key: init.headers.Authorization, text: await init.body.text() })
      const { status, body } = await (typeof replies === 'function' ? replies(url) : replies.shift())
      return { ok: status < 400, status, json: async () => body }
    },
    setTimeout: (fn, wait) => { waits.push(wait); return timers.push(fn) },
    clearTimeout() {},
    console,
    Blob,
  })
  ready()
  if (!hash) window._msNavigate('chat')

  return {
    requests,
    /** The files and parts of files that were sent. */
    sent,
    urls,
    /** How long the page wanted to wait, each time. */
    waits,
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
    /** Presses a key in an element. */
    press(key, tagName) {
      onDocument.keydown({ key, target: { tagName }, preventDefault() {} })
    },
    go: (page, data) => window._msNavigate(page, data),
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
    /** Uploads files, then polls as often as there are files. */
    async upload(...files) {
      await this.choose(...files)
      for (let n = byId('app-main').innerHTML.split('class="upload-progress"').length - 1; n > 0; n--) await this.passTime()
    },
    /** Lets everything that the page waits for happen. */
    async passTime() {
      timers.splice(0).forEach((fn) => fn())
      await new Promise((resolve) => setTimeout(resolve, 2))
    },
    drop(...files) {
      byId('upload-zone').listeners.drop({ preventDefault() {}, stopPropagation() {}, dataTransfer: { files } })
    },
    /** Uploads files, until the page waits for something. */
    async choose(...files) {
      window._msNavigate('upload')
      if (files.length === 0) files = ['conversations.json']
      byId('upload-input').files = files.map((file) => (typeof file === 'string' ? new File(['[]'], file) : file))
      byId('upload-input').listeners.change()
      for (let turns = 0; turns < 500 && (turns === 0 || (!/>\s*Paused/.test(byId('app-main').innerHTML) && />\s*(Uploading|Waiting for)/.test(byId('app-main').innerHTML))); turns++) {
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
    },
    open: (conversation) => window._msNavigate('detail', conversation),
    async ask(question) {
      byId('chat-input').value = question
      byId('chat-send').listeners.click()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}
