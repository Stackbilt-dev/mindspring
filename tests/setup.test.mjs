import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SetupError, setup, withNamespace, withTemporaryFiles } from '../tools/setup.mjs'

const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')

/** A Cloudflare account, as far as setup uses it. A command that is not known fails the test. */
function account({ failing = () => false, declining = () => false, worker = null } = {}) {
  const state = { indexes: new Map(), queues: new Set(), databases: new Set(), buckets: new Set(), namespaces: [], migrated: 0, deploys: 0, worker, log: '', files: null }
  const missing = (output) => ({ ok: false, output })
  const run = (args) => {
    const command = args.join(' ')
    if (failing(command)) return { ok: false, output: 'Error: fetch failed' }
    const [a, b, c] = args
    const done = (output = '') => ({ ok: true, output })
    if (command === 'whoami --json') return done('{}')
    if (command === 'vectorize list --json') return done(JSON.stringify([...state.indexes.keys()].map((name) => ({ name }))))
    if (`${a} ${b}` === 'vectorize create') {
      if (state.indexes.has(c)) return missing('duplicate_name')
      state.indexes.set(c, { options: args.slice(3), metadata: [] })
      return done()
    }
    if (`${a} ${b}` === 'vectorize list-metadata-index') return done(JSON.stringify(state.indexes.get(c).metadata.map((propertyName) => ({ propertyName }))))
    if (`${a} ${b}` === 'vectorize create-metadata-index') {
      state.indexes.get(c).metadata.push(args[3].split('=')[1])
      return done()
    }
    if (`${a} ${b}` === 'queues info') return state.queues.has(c) ? done() : missing('does not exist')
    if (`${a} ${b}` === 'queues create') return state.queues.add(c), done()
    if (`${a} ${b}` === 'd1 info') return state.databases.has(c) ? done('{}') : missing("Couldn't find DB")
    if (`${a} ${b}` === 'd1 create') return state.databases.add(c), done()
    if (`${a} ${b} ${c}` === 'r2 bucket info') return state.buckets.has(args[3]) ? done('{}') : missing('The specified bucket does not exist')
    if (`${a} ${b} ${c}` === 'r2 bucket create') return state.buckets.add(args[3]), done()
    if (command === 'kv namespace list') return done(JSON.stringify(state.namespaces))
    if (`${a} ${b} ${c}` === 'kv namespace create') {
      if (state.namespaces.some(({ title }) => title === args[3])) return missing('already exists')
      return state.namespaces.push({ id: 'k1', title: 'other' }, { id: 'k2', title: args[3] }), done()
    }
    if (command === 'd1 migrations apply DB --remote') {
      if (!state.databases.size) return missing('no DB')
      if (!declining(command)) state.migrated++
      return done()
    }
    if (command === 'd1 migrations list DB --remote') return done(state.migrated ? '✅ No migrations to apply!' : '0002_v2.sql')
    if (command === 'deployments list --json') return state.worker ? done(JSON.stringify(Array.from({ length: state.deploys }, (_, id) => ({ id })))) : missing('not found')
    if (command === 'secret list --format json') {
      if (!state.worker) return missing('Worker "mindspring" not found.\n\nIf this is a new Worker, run `wrangler deploy` first to create it.')
      return done(JSON.stringify(Object.keys(state.worker).map((name) => ({ name, type: 'secret_text' }))))
    }
    if (a === 'deploy') {
      expect(state.migrated, 'migrations before the deploy').toBeGreaterThan(0)
      if (declining(command)) return done()
      if (args.length > 1) expect(args.slice(1)).toEqual(['--config', 'temporary.toml', '--secrets-file', 'secrets.json'])
      // Without a Worker to take the namespace from, Wrangler would try to create one with the same name.
      if (!state.worker) expect(state.files.config).toContain('binding = "KV"\nid = "k2"\n')
      state.worker = { ...state.worker, ...(state.files && JSON.parse(state.files.secrets)) }
      state.deploys++
      return done()
    }
    throw new Error(`Unexpected command: ${command}`)
  }
  const withFiles = (content, use) => {
    state.files = content
    try {
      use({ secrets: 'secrets.json', config: 'temporary.toml' })
    } finally {
      state.files = null
    }
  }
  const install = () => setup({ run, log: (text) => (state.log += text + '\n'), config, withFiles })
  return { state, install }
}

describe('npm run setup', () => {
  it('creates what the Worker needs, and shows the admin key that it deploys', () => {
    const { state, install } = account()
    install()
    expect([...state.indexes]).toEqual([
      ['mindspring-messages', { options: ['--dimensions=512', '--metric=cosine'], metadata: [] }],
      ['mindspring-conversations', { options: ['--dimensions=1024', '--metric=cosine'], metadata: ['notebook_id'] }],
    ])
    expect(state.worker.ADMIN_KEY).toMatch(/^ms_[0-9a-f]{64}$/)
    expect(state.log).toContain(state.worker.ADMIN_KEY)
  })

  it('uses the names in wrangler.toml, which has no IDs of anybody', () => {
    const { state, install } = account()
    install()
    for (const name of [...state.indexes.keys(), ...state.queues, ...state.databases, ...state.buckets]) expect(config).toContain(`"${name}"`)
    expect(config).not.toMatch(/^\s*(\w+_)?id\s*=/m)
    expect(config).not.toMatch(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-/)
  })

  it('changes nothing but the code the second time, and keeps the admin key', () => {
    const { state, install } = account()
    install()
    const before = structuredClone({ indexes: state.indexes, queues: state.queues, databases: state.databases, worker: state.worker })
    state.log = ''
    install()
    expect({ indexes: state.indexes, queues: state.queues, databases: state.databases, worker: state.worker }).toEqual(before)
    expect(state.log).not.toContain('ms_')
  })

  it('gives a Worker from before v0.5 an admin key, and keeps its other secrets', () => {
    const { state, install } = account({ worker: { OTHER: 'x' } })
    install()
    expect(state.worker).toEqual({ OTHER: 'x', ADMIN_KEY: expect.stringMatching(/^ms_/) })
  })

  it('stops with the reason at any command that fails, and works when run again', () => {
    const commands = ['whoami', 'vectorize list', 'vectorize create', 'vectorize create-metadata', 'r2 bucket create', 'queues create', 'd1 create', 'd1 migrations apply', 'd1 migrations list', 'secret list', 'kv namespace create', 'deploy ']
    for (const command of commands) {
      let broken = true
      const { state, install } = account({ failing: (line) => broken && line.startsWith(command) })
      expect(install, command).toThrow(SetupError)
      expect(state.worker, command).toBeNull()
      broken = false
      install()
      expect(state.log.trim().split('\n').some((line) => line.includes(state.worker.ADMIN_KEY)), command).toBe(true)
    }
  })

  it('does not say it is done when a question was answered with no', () => {
    for (const command of ['d1 migrations apply', 'deploy']) {
      for (const worker of [null, { ADMIN_KEY: 'mine' }]) {
        const { state, install } = account({ worker, declining: (line) => line.startsWith(command) })
        expect(install, command).toThrow(command === 'deploy' ? 'Nothing was deployed' : 'The database was not updated')
        expect(state.log).not.toContain('Done')
        expect(state.worker).toEqual(worker)
      }
    }
  })

  it('leaves the namespace of a Worker that is there alone', () => {
    const { state, install } = account({ worker: { OTHER: 'x' } })
    install()
    expect(state.namespaces).toEqual([])
  })

  it('removes its temporary files, also after a failure', () => {
    for (const fails of [false, true]) {
      let files
      const use = () => withTemporaryFiles({ secrets: 'key', config: withNamespace(config, 'k2') }, (names) => {
        files = names
        expect(readFileSync(names.secrets, 'utf8')).toBe('key')
        expect(readFileSync(names.config, 'utf8')).toContain('id = "k2"')
        if (fails) throw new Error('stop')
      })
      if (fails) expect(use).toThrow('stop')
      else use()
      expect([files.secrets, dirname(files.secrets), files.config].filter((name) => existsSync(name))).toEqual([])
    }
  })

  it('does not replace the admin key when it cannot check for one', () => {
    const { state, install } = account({ worker: { ADMIN_KEY: 'mine' }, failing: (line) => line.startsWith('secret list') })
    expect(install).toThrow('Could not check for an admin key')
    expect(state.worker).toEqual({ ADMIN_KEY: 'mine' })
  })
})

describe('docs', () => {
  it('name no deployment of anybody', () => {
    for (const file of ['README.md', 'docs/AGENT_API_GUIDE.md', 'tools/smoke-v2.mjs', '.env.example', 'openapi.yaml', 'frontend/app.js']) {
      const url = new URL(`../${file}`, import.meta.url)
      expect(existsSync(url)).toBe(true)
      const hosts = [...readFileSync(url, 'utf8').matchAll(/https:\/\/[\w.<>-]*workers\.dev/g)].map(([host]) => host)
      expect(hosts.filter((host) => !/<your-subdomain>|\.example\.|\{/.test(host)), file).toEqual([])
    }
  })
})
