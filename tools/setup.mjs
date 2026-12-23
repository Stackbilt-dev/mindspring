#!/usr/bin/env node
/**
 * Installs MindSpring in your Cloudflare account, or updates it: npm run setup
 *
 * Creates what is missing, updates the database, then deploys. Nothing is deleted
 * or emptied, so it can be run again, also after it stopped halfway. Wrangler could
 * create some of it while deploying, but cannot continue if that deploy then fails.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DATABASE = 'mindspring-db'
const BUCKET = 'mindspring-uploads'
const NAMESPACE = 'mindspring-kv'
const QUEUES = ['mindspring-ingestion', 'mindspring-ingestion-dlq']
const INDEXES = [
  { name: 'mindspring-messages', dimensions: 512 },
  { name: 'mindspring-conversations', dimensions: 1024, metadata: 'notebook_id' },
]
/** What "wrangler secret list" says before the first deploy. */
const NO_SUCH_WORKER = /Worker "[^"]*"[^\n]* not found/

export class SetupError extends Error {}

/**
 * `run(args)` runs Wrangler and returns `{ ok, output }`. With `{ show: true }` the
 * user sees the output and can answer questions. `withFiles(content, use)` calls `use`
 * with the names of files that hold it, and removes them afterwards.
 */
export function setup({ run, log, config, withFiles }) {
  const must = (args, options) => {
    const result = run(args, options)
    if (!result.ok) throw new SetupError(`This command failed: npx wrangler ${args.join(' ')}\n${result.output ?? ''}`.trim())
    return result
  }
  const json = (args) => JSON.parse(must([...args, '--json']).output)

  const user = run(['whoami', '--json'])
  if (!user.ok) throw new SetupError(`Not logged in to Cloudflare. Run "npx wrangler login", then "npm run setup" again.\n${user.output}`.trim())

  log('Search indexes')
  const indexes = new Set(json(['vectorize', 'list']).map((index) => index.name))
  for (const { name, dimensions, metadata } of INDEXES) {
    if (!indexes.has(name)) must(['vectorize', 'create', name, `--dimensions=${dimensions}`, '--metric=cosine'])
    if (metadata && !json(['vectorize', 'list-metadata-index', name]).some((index) => index.propertyName === metadata)) {
      must(['vectorize', 'create-metadata-index', name, `--property-name=${metadata}`, '--type=string'])
    }
  }

  log('File storage and queues')
  if (!run(['r2', 'bucket', 'info', BUCKET, '--json']).ok) must(['r2', 'bucket', 'create', BUCKET])
  for (const queue of QUEUES) if (!run(['queues', 'info', queue]).ok) must(['queues', 'create', queue])

  log('Database. If there are updates for it, MindSpring may not answer for a moment.')
  if (!run(['d1', 'info', DATABASE, '--json']).ok) must(['d1', 'create', DATABASE])
  must(['d1', 'migrations', 'apply', 'DB', '--remote'])
  const left = must(['d1', 'migrations', 'list', 'DB', '--remote']).output
  if (!left.includes('No migrations to apply')) throw new SetupError(`The database was not updated.\n${left}`)

  const findNamespace = () => {
    const find = () => JSON.parse(must(['kv', 'namespace', 'list']).output).find((namespace) => namespace.title === NAMESPACE)
    if (!find()) must(['kv', 'namespace', 'create', NAMESPACE])
    const found = find()
    if (!found) throw new SetupError(`The KV namespace ${NAMESPACE} was created, but is not in the list yet. Run "npm run setup" again in a minute.`)
    return found.id
  }

  const secrets = run(['secret', 'list', '--format', 'json'])
  // Any other failure must stop here: a new key would replace the one in use.
  if (!secrets.ok && !NO_SUCH_WORKER.test(secrets.output)) throw new SetupError(`Could not check for an admin key.\n${secrets.output}`)
  const hasKey = secrets.ok && JSON.parse(secrets.output).some((secret) => secret.name === 'ADMIN_KEY')

  const lastDeploy = () => {
    const { ok, output } = run(['deployments', 'list', '--json'])
    return ok ? JSON.stringify(JSON.parse(output).map((deployment) => deployment.id).sort()) : 'none'
  }
  /** Wrangler also ends without an error when a question is answered with no. */
  const deploy = (...options) => {
    const before = lastDeploy()
    must(['deploy', ...options], { show: true })
    if (lastDeploy() === before) throw new SetupError('Nothing was deployed. Run "npm run setup" again when you want to.')
  }

  if (hasKey) {
    log('Deploying. Your admin key stays the same. To replace it, run "npx wrangler secret put ADMIN_KEY".')
    deploy()
    return
  }
  const key = `ms_${randomBytes(32).toString('hex')}`
  // Before the deploy, because the key can be in use even if a later step of it fails.
  log(`Your admin key. It is not shown again, so store it in a password manager now:\n\n  ${key}\n`)
  // A Worker that is there already keeps its namespace, whatever its name is.
  const deployConfig = secrets.ok ? config : withNamespace(config, findNamespace())
  log('Deploying')
  try {
    withFiles({ secrets: JSON.stringify({ ADMIN_KEY: key }), config: deployConfig }, (files) => deploy('--config', files.config, '--secrets-file', files.secrets))
  } catch (err) {
    if (err instanceof SetupError) err.message += '\n\nForget the admin key above if the next run shows another one.'
    throw err
  }
  log('Done. Open the address above, go to Settings and enter the admin key.')
}

/** The same configuration with the ID of the KV namespace, which a first deploy needs. */
export function withNamespace(config, id) {
  const binding = /^binding = "KV"$/m
  if (!binding.test(config)) throw new SetupError('There is no KV binding in wrangler.toml')
  return config.replace(binding, `binding = "KV"\nid = "${id}"`)
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function runWrangler(args, { show = false } = {}) {
  const wrangler = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js')
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [wrangler, ...args], {
    stdio: show ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    cwd: root,
  })
  const ok = status === 0
  return { ok, output: error ? String(error) : ok ? stdout : `${stdout ?? ''}${stderr ?? ''}` }
}

/** The secrets go to a private folder. The configuration has paths, so it has to be beside wrangler.toml. */
export function withTemporaryFiles({ secrets, config }, use) {
  const folder = mkdtempSync(join(tmpdir(), 'mindspring-'))
  const files = { secrets: join(folder, 'secrets.json'), config: join(root, 'wrangler.setup.toml') }
  try {
    writeFileSync(files.secrets, secrets, { mode: 0o600 })
    writeFileSync(files.config, config)
    use(files)
  } finally {
    rmSync(files.secrets, { force: true })
    rmSync(files.config, { force: true })
    rmdirSync(folder)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const config = readFileSync(join(root, 'wrangler.toml'), 'utf8').replaceAll('\r\n', '\n')
    setup({ run: runWrangler, log: (text) => console.log(`\n${text}`), config, withFiles: withTemporaryFiles })
  } catch (err) {
    if (!(err instanceof SetupError)) throw err
    console.error(`\n${err.message}`)
    process.exitCode = 1
  }
}
