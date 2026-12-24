import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const folder = new URL('../frontend/', import.meta.url)
const read = (file) => readFileSync(new URL(file, folder), 'utf8')
const files = readdirSync(folder, { recursive: true }).map((file) => file.replaceAll('\\', '/'))

describe('the web page', () => {
  it('names no other server', () => {
    // Any address with a dot in its host name, however it is used. One that a script puts together from parts is not seen here.
    const address = /(?:[a-z]+:)?\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi
    const texts = files.filter((file) => /\.(css|html|js)$/.test(file))
    expect(texts).toContain('styles.css')
    expect(texts.flatMap((file) => (read(file).match(address) ?? []).map((found) => `${file}: ${found}`)).sort()).toEqual([
      'app.js: https://mindspring.example.workers.dev', // The example in an empty field
      'export-zip.js: https://pkware.cachefly.net', // In a comment
      'index.html: http://www.w3.org', // The name of the SVG format, which nothing loads
    ])
  })

  it('has every font that it names, with its license', () => {
    const css = read('styles.css')
    const urls = [...css.matchAll(/url\('([^']+)'\)/g)].map(([, url]) => url)
    expect(urls.sort()).toEqual(files.filter((file) => file.endsWith('.woff2')).sort())
    for (const url of urls) expect(readFileSync(new URL(url, folder)).subarray(0, 4).toString(), url).toBe('wOF2')
    // Each file is used for the font, style and characters that its name says.
    const named = [...css.matchAll(/@font-face \{\s*font-family: '([^']+)';\s*font-style: (\w+);[^}]*?url\('([^']+)'\)[^}]*?unicode-range: (U\+0100)?/g)]
    expect(named).toHaveLength(urls.length)
    for (const [, name, style, url, extended] of named) {
      expect(url).toBe(`fonts/${name.replaceAll(' ', '-').toLowerCase()}-latin${extended ? '-ext' : ''}-wght-${style}.woff2`)
    }

    const faces = new Set([...css.matchAll(/@font-face \{\s*font-family: '([^']+)'/g)].map(([, name]) => name))
    const used = [...css.matchAll(/--font-\w+:\s*'([^']+)'/g)].map(([, name]) => name)
    expect(used).toHaveLength(3)
    for (const name of used) {
      expect(faces, name).toContain(name)
      expect(existsSync(new URL(`fonts/${name.replaceAll(' ', '-').toLowerCase()}-LICENSE.txt`, folder)), name).toBe(true)
    }
  })
})
