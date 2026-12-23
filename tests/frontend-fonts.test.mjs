import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const folder = new URL('../frontend/', import.meta.url)
const read = (file) => readFileSync(new URL(file, folder), 'utf8')
const files = readdirSync(folder, { recursive: true }).map((file) => file.replaceAll('\\', '/'))

describe('the web page', () => {
  it('loads nothing from another server', () => {
    // Every way to load something: url() and @import in CSS, attributes that load in HTML, and calls in scripts.
    const loads = /url\(\s*['"]?(?:https?:)?\/\/|@import|<(?:link|script|img|iframe)[^>]*(?:href|src)=["'](?:https?:)?\/\/|(?:fetch|import|importScripts|EventSource|WebSocket)\(\s*['"`](?:https?|wss?):/gi
    const texts = files.filter((file) => /\.(css|html|js)$/.test(file))
    expect(texts).toContain('styles.css')
    for (const file of texts) expect(read(file).match(loads), file).toBeNull()
  })

  it('has every font that it names, with its license', () => {
    const css = read('styles.css')
    const urls = [...css.matchAll(/url\('([^']+)'\)/g)].map(([, url]) => url)
    expect(urls.sort()).toEqual(files.filter((file) => file.endsWith('.woff2')).sort())
    for (const url of urls) expect(readFileSync(new URL(url, folder)).subarray(0, 4).toString(), url).toBe('wOF2')

    const faces = new Set([...css.matchAll(/@font-face \{\s*font-family: '([^']+)'/g)].map(([, name]) => name))
    const used = [...css.matchAll(/--font-\w+:\s*'([^']+)'/g)].map(([, name]) => name)
    expect(used).toHaveLength(3)
    for (const name of used) {
      expect(faces, name).toContain(name)
      expect(existsSync(new URL(`fonts/${name.replaceAll(' ', '-').toLowerCase()}-LICENSE.txt`, folder)), name).toBe(true)
    }
  })
})
