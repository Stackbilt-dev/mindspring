import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'

const root = new URL('..', import.meta.url)
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '*.md'], { cwd: root, encoding: 'utf8' }).split('\n').filter((file) => file && existsSync(new URL(file, root)))
const text = (file) => readFileSync(new URL(file, root), 'utf8')
/** As GitHub makes them from headings. */
const anchors = (file) => [...text(file).replace(/^ *```[\s\S]*?^ *```/gm, '').matchAll(/^#+ (.+?)\r?$/gm)].map(([, title]) => title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replaceAll(' ', '-'))

it('links in the docs lead to files and headings that exist', () => {
  const broken = []
  for (const file of files) {
    for (const [, link] of text(file).matchAll(/(?:\]\(|\b(?:src|href)=")(?!https?:|mailto:)([^)"\s]+)/g)) {
      const [path, anchor] = link.split('#')
      const target = path ? join(dirname(file), path).replaceAll('\\', '/') : file
      if (!existsSync(new URL(target, root)) || (anchor && !anchors(target).includes(anchor))) broken.push(`${file}: ${link}`)
    }
  }
  expect(files).toContain('README.md')
  expect(broken).toEqual([])
})
