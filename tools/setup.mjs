#!/usr/bin/env node
/**
 * Installs MindSpring in your Cloudflare account, or updates it: npm run setup
 *
 * Creates what is missing, updates the database, then deploys. Nothing is deleted
 * or emptied, so it can be run again, also after it stopped halfway. Wrangler
 * creates the KV namespace, the R2 bucket and the import queue when it deploys.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DATABASE = 'mindspring-db'
const FAILED_IMPORTS = 'mindspring-ingestion-dlq'
const INDEXES = [
  { name: 'mindspring-messages', dimensions: 512 },
  { name: 'mindspring-conversations', dimensions: 1024, metadata: 'notebook_id' },
]
/** What "wrangler secret list" says before the first deploy. */
const NO_SUCH_WORKER = /Worker "[^"]*"[^\n]* not found/

export class SetupError extends Error {}

/**
 * `run(args)` runs Wrangler and returns `{ ok, output }`. With `{ show: true }` the
 * user sees the output and can answer questions.
 */
export function setup({ run, log, withSecretsFile }) {
  const must = (args, options) => {
    const result = run(args, options)
    if (!result.ok) throw new SetupError(`This command failed: npx wrangler ${args.join(' ')}\n${result.output ?? ''}`.trim())
    return result
  }
  const json = (args) => JSON.parse(must([...args, '--json']).output)

  if (!run(['whoami', '--json']).ok) throw new SetupError('Not logged in to Cloudflare. Run "npx wrangler login", then "npm run setup" again.')

  log('Search indexes')
  const indexes = new Set(json(['vectorize', 'list']).map((index) => index.name))
  for (const { name, dimensions, metadata } of INDEXES) {
    if (!indexes.has(name)) must(['vectorize', 'create', name, `--dimensions=${dimensions}`, '--metric=cosine'])
    if (metadata && !json(['vectorize', 'list-metadata-index', name]).some((index) => index.propertyName === metadata)) {
      must(['vectorize', 'create-metadata-index', name, `--property-name=${metadata}`, '--type=string'])
    }
  }

  log('Queue for imports that failed')
  if (!run(['queues', 'info', FAILED_IMPORTS]).ok) must(['queues', 'create', FAILED_IMPORTS])

  log('Database')
  if (!run(['d1', 'info', DATABASE, '--json']).ok) must(['d1', 'create', DATABASE])
  must(['d1', 'migrations', 'apply', 'DB', '--remote'], { show: true })

  const secrets = run(['secret', 'list', '--format', 'json'])
  // Any other failure must stop here: a new key would replace the one in use.
  if (!secrets.ok && !NO_SUCH_WORKER.test(secrets.output)) throw new SetupError(`Could not check for an admin key.\n${secrets.output}`)
  const hasKey = secrets.ok && JSON.parse(secrets.output).some((secret) => secret.name === 'ADMIN_KEY')

  if (hasKey) {
    log('Deploying. Your admin key stays the same. To replace it, run "npx wrangler secret put ADMIN_KEY".')
    must(['deploy'], { show: true })
    return
  }
  const key = `ms_${randomBytes(32).toString('hex')}`
  // Before the deploy, because the key can be in use even if a later step of it fails.
  log(`Your admin key. It is not shown again, so store it in a password manager now:\n\n  ${key}\n`)
  log('Deploying')
  withSecretsFile(JSON.stringify({ ADMIN_KEY: key }), (file) => must(['deploy', '--secrets-file', file], { show: true }))
  log('Done. Open the address above, go to Settings and enter the admin key.')
}

function runWrangler(args, { show = false } = {}) {
  const wrangler = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js')
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [wrangler, ...args], {
    stdio: show ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
  })
  const ok = status === 0
  return { ok, output: error ? String(error) : ok ? stdout : `${stdout ?? ''}${stderr ?? ''}` }
}

function withSecretsFile(content, use) {
  const folder = mkdtempSync(join(tmpdir(), 'mindspring-'))
  try {
    const file = join(folder, 'secrets.json')
    writeFileSync(file, content, { mode: 0o600 })
    use(file)
  } finally {
    rmSync(folder, { recursive: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    setup({ run: runWrangler, log: (text) => console.log(`\n${text}`), withSecretsFile })
  } catch (err) {
    if (!(err instanceof SetupError)) throw err
    console.error(`\n${err.message}`)
    process.exitCode = 1
  }
}
