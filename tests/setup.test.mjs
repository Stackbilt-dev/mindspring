import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SetupError, setting, setup, withNamespace, withTemporaryFiles } from '../tools/setup.mjs'

const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')

/** What a Worker from before v0.5 uses. */
const OLD = [
  { type: 'kv_namespace', name: 'KV', namespace_id: 'kv-of-the-user' },
  { type: 'd1', name: 'DB', id: 'id of mindspring-db' },
  { type: 'r2_bucket', name: 'UPLOADS_BUCKET', bucket_name: 'mindspring-uploads' },
  { type: 'queue', name: 'INGESTION_QUEUE', queue_name: 'mindspring-ingestion' },
  { type: 'vectorize', name: 'VECTORIZE', index_name: 'mindspring-conversations' },
  { type: 'ai', name: 'AI' },
  { type: 'plain_text', name: 'BATCH_SIZE', text: '100' },
]

/** A Cloudflare account, as far as setup uses it. A command that is not known fails the test. */
function account({ failing = () => false, declining = () => false, worker = null, bindings = OLD, wrangler = config } = {}) {
  const state = { indexes: new Map(), queues: new Set(), databases: new Set(), buckets: new Set(), namespaces: [], migrated: 0, deploys: worker ? 1 : 0, created: 0, worker, bindings, log: '', files: null }
  if (worker) for (const { type, id } of bindings) if (type === 'd1') state.databases.add(id.replace('id of ', ''))
  const missing = (output) => ({ ok: false, output })
  const run = (args) => {
    const command = args.join(' ')
    if (failing(command)) return { ok: false, output: 'Error: fetch failed' }
    const [a, b, c] = args
    if (args.includes('create') || b === 'create-metadata-index') state.created++
    const done = (output = '') => ({ ok: true, output })
    if (command === 'whoami --json') return done('{}')
    if (command === 'vectorize list --json') return done(JSON.stringify([...state.indexes.keys()].map((name) => ({ name }))))
    if (`${a} ${b}` === 'vectorize create') {
      if (state.indexes.has(c)) return missing('duplicate_name')
      state.indexes.set(c, { options: args.slice(3), metadata: [] })
      return done()
    }
    if (`${a} ${b}` === 'vectorize list-metadata-index') return done(JSON.stringify(state.indexes.get(c).metadata.map((index) => ({ propertyName: index.split(' ')[0] }))))
    if (`${a} ${b}` === 'vectorize create-metadata-index') {
      state.indexes.get(c).metadata.push(args.slice(3).map((option) => option.split('=')[1]).join(' '))
      return done()
    }
    if (`${a} ${b}` === 'queues info') return state.queues.has(c) ? done() : missing('does not exist')
    if (`${a} ${b}` === 'queues create') return state.queues.add(c), done()
    if (command === 'd1 list --json') return done(JSON.stringify([...state.databases].map((name) => ({ name, uuid: `id of ${name}` }))))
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
    if (command === 'deployments list --json') return state.worker ? done(JSON.stringify(Array.from({ length: state.deploys }, (_, id) => ({ id, versions: [{ version_id: `v${id}` }] })))) : missing('not found')
    if (`${a} ${b}` === 'versions view') {
      expect(c, 'the latest version').toBe(`v${state.deploys - 1}`)
      return done(JSON.stringify({ resources: { bindings: state.bindings } }))
    }
    if (command === 'secret list --format json') {
      if (!state.worker) return missing('Worker "mindspring" not found.\n\nIf this is a new Worker, run `wrangler deploy` first to create it.')
      return done(JSON.stringify(Object.keys(state.worker).map((name) => ({ name, type: 'secret_text' }))))
    }
    if (a === 'deploy') {
      expect(state.migrated, 'migrations before the deploy').toBeGreaterThan(0)
      if (declining(command)) return done()
      for (const queue of ['mindspring-ingestion', 'mindspring-ingestion-dlq']) expect(state.queues).toContain(queue)
      expect(args.slice(1)).toEqual(['--config', 'temporary.toml', '--secrets-file', 'secrets.json'])
      // Without a namespace to keep, Wrangler would try to create one with the same name.
      const deployed = state.worker && state.bindings.find(({ name }) => name === 'KV')?.namespace_id
      state.namespace = setting(state.files.config, 'kv_namespaces', 'id') ?? deployed
      expect(state.namespace, 'an ID or a namespace to keep').toBeTruthy()
      state.bindings = OLD.map((binding) => (binding.name === 'KV' ? { ...binding, namespace_id: state.namespace } : binding))
      state.worker = { ...state.worker, ...JSON.parse(state.files.secrets) }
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
  const install = () => setup({ run, log: (text) => (state.log += text + '\n'), config: wrangler, withFiles })
  return { state, install }
}

describe('npm run setup', () => {
  it('creates what the Worker needs, and shows the admin key that it deploys', () => {
    const { state, install } = account()
    install()
    expect([...state.indexes]).toEqual([
      ['mindspring-messages', { options: ['--dimensions=512', '--metric=cosine'], metadata: ['create_time number', 'source string'] }],
      ['mindspring-conversations', { options: ['--dimensions=1024', '--metric=cosine'], metadata: ['notebook_id string'] }],
    ])
    expect(state.worker.ADMIN_KEY).toMatch(/^ms_[0-9a-f]{64}$/)
    expect(state.log).toContain(state.worker.ADMIN_KEY)
  })

  it('says so when conversations may already be stored outside a metadata index that it creates', () => {
    const { state, install } = account()
    state.indexes.set('mindspring-messages', { options: [], metadata: ['source string'] })
    install()
    expect(state.indexes.get('mindspring-messages').metadata).toEqual(['source string', 'create_time number'])
    expect(state.log).toContain('If conversations are already in the index mindspring-messages, filters by create_time will leave them out.')
    state.log = ''
    install()
    expect(state.log).not.toContain('will leave them out')
    const fresh = account()
    fresh.install()
    expect(fresh.state.log).not.toContain('will leave them out')
  })

  it('uses the names in wrangler.toml, which has no IDs of anybody', () => {
    const { state, install } = account()
    install()
    for (const name of [...state.indexes.keys(), ...state.queues, ...state.databases, ...state.buckets]) expect(config).toContain(`"${name}"`)
    // The number of a rate limit is ours, and not an ID that Cloudflare gave to an account.
    expect(config.replace(/^namespace_id = "\d{8}"$/gm, '')).not.toMatch(/^\s*(\w+_)?id\s*=/m)
    expect(config).not.toMatch(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-/)
  })

  it('keeps what people search for out of the logs of Cloudflare, which are on by default', () => {
    expect(config).toMatch(/^\[observability\]\nredact_query_string = true$/m)
    expect(config).toMatch(/^\[observability\.logs\]\nenabled = true.*\ninvocation_logs = false$/m)
  })

  it('changes nothing but the code the second time, and keeps the admin key', () => {
    const { state, install } = account()
    install()
    const before = structuredClone({ indexes: state.indexes, queues: state.queues, databases: state.databases, worker: state.worker })
    state.log = ''
    install()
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
    const commands = ['whoami', 'vectorize list', 'vectorize create', 'vectorize create-metadata', 'r2 bucket create', 'queues create', 'd1 create', 'd1 migrations apply', 'd1 migrations list', 'd1 list', 'secret list', 'kv namespace create', 'deploy ']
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
    for (const worker of [{ OTHER: 'x' }, { ADMIN_KEY: 'mine' }]) {
      const { state, install } = account({ worker })
      install()
      expect([state.namespaces, state.namespace]).toEqual([[], 'kv-of-the-user'])
    }
  })

  it('finds the namespace for a Worker that has none, such as after "wrangler secret put"', () => {
    for (const worker of [{}, { ADMIN_KEY: 'mine' }]) {
      const { state, install } = account({ worker, bindings: [] })
      state.namespaces.push({ id: 'left', title: 'mindspring-kv' })
      install()
      expect(state.namespace).toBe('left')
    }
  })

  it('changes nothing when the deployed Worker uses storage with another name', () => {
    const others = { DB: { id: 'id of my-db' }, UPLOADS_BUCKET: { bucket_name: 'my-bucket' }, INGESTION_QUEUE: { queue_name: 'my-queue' }, VECTORIZE: { index_name: 'my-index' } }
    for (const [name, other] of Object.entries(others)) {
      const bindings = OLD.map((binding) => (binding.name === name ? { ...binding, ...other } : binding))
      const { state, install } = account({ worker: { ADMIN_KEY: 'mine' }, bindings })
      expect(install, name).toThrow(`${name}: ${Object.values(other)[0].replace('id of ', '')} is deployed, mindspring-`)
      expect([state.created, state.migrated, state.deploys], name).toEqual([0, 0, 1])
    }
  })

  it('uses other names and IDs when they are in wrangler.toml', () => {
    const wrangler = config
      .replace('database_name = "mindspring-db"', 'database_name = "my-db"\ndatabase_id = "id of my-db"  # mine')
      .replace('binding = "KV"', 'binding = "KV"\nid = "kv-of-the-user" # mine')
      .replace('"mindspring-uploads"', '"my-bucket"')
    const bindings = OLD.map((binding) => ({ ...binding, ...{ DB: { id: 'id of my-db' }, UPLOADS_BUCKET: { bucket_name: 'my-bucket' } }[binding.name] }))
    const { state, install } = account({ worker: {}, bindings, wrangler })
    install()
    expect([[...state.databases], [...state.buckets], state.namespaces, state.namespace]).toEqual([['my-db'], ['my-bucket'], [], 'kv-of-the-user'])
    // Only the ID was needed before v0.5, so the name can still be the one of this repository.
    const onlyId = account({ worker: {}, bindings, wrangler: wrangler.replace('database_name = "my-db"', 'database_name = "mindspring-db"') })
    onlyId.install()
    expect([...onlyId.state.databases]).toEqual(['my-db'])
    const elsewhere = account({ worker: {}, bindings, wrangler: wrangler.replace('"kv-of-the-user"', '"another"') })
    expect(elsewhere.install).toThrow('KV: kv-of-the-user is deployed, another is in wrangler.toml')
  })

  it('creates the database for a Worker that has none', () => {
    const { state, install } = account({ worker: {}, bindings: OLD.filter(({ name }) => name !== 'DB') })
    install()
    expect([...state.databases]).toEqual(['mindspring-db'])
  })

  it('does not say that nothing was deployed when it could not check', () => {
    let checks = 0
    const { state, install } = account({ worker: { ADMIN_KEY: 'mine' }, failing: (line) => line.startsWith('deployments list') && ++checks === 2 })
    expect(install).toThrow('This command failed: npx wrangler deployments list')
    expect(state.deploys).toBe(2)
  })

  it('says to forget an admin key that may not have been deployed', () => {
    const { install } = account({ failing: (line) => line.startsWith('deploy ') })
    expect(install).toThrow('Forget the admin key above')
  })

  it('also starts from a folder that is a link', () => {
    const folder = mkdtempSync(join(tmpdir(), 'mindspring-test-'))
    const link = join(folder, 'link')
    symlinkSync(fileURLToPath(new URL('../tools', import.meta.url)), link, 'junction')
    try {
      // The address is not in use, so this cannot reach an account.
      const env = { ...process.env, CLOUDFLARE_API_TOKEN: 'none', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9', WRANGLER_SEND_METRICS: 'false' }
      const { stderr, status } = spawnSync(process.execPath, [join(link, 'setup.mjs')], { env, encoding: 'utf8' })
      expect(stderr).toContain('Not logged in to Cloudflare')
      expect(status).toBe(1)
    } finally {
      unlinkSync(link)
      rmdirSync(folder)
    }
  }, 60_000)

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
