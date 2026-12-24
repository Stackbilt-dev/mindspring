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
import { mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAMESPACE = 'mindspring-kv'
const INDEXES = [
  { binding: 'CONVERSATION_INDEX', dimensions: 512, metadata: { create_time: 'number', source: 'string' } },
  { binding: 'VECTORIZE', dimensions: 1024, metadata: { notebook_id: 'string' } },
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

  const names = {
    database: setting(config, 'd1_databases', 'database_name'),
    bucket: setting(config, 'r2_buckets', 'bucket_name'),
    queue: setting(config, 'queues.producers', 'queue'),
    failed: setting(config, 'queues.consumers', 'dead_letter_queue'),
  }
  const databases = json(['d1', 'list'])
  const databaseName = (id) => databases.find((database) => database.uuid === id)?.name ?? id

  log('Checking what is deployed')
  /** The names of the Worker's secrets, or null if there is no Worker. */
  const listSecrets = () => {
    const { ok, output } = run(['secret', 'list', '--format', 'json'])
    // Any other failure must stop here: a new key would replace the one in use.
    if (!ok && !NO_SUCH_WORKER.test(output)) throw new SetupError(`Could not check for an admin key.\n${output}`)
    return ok ? JSON.parse(output).map((secret) => secret.name) : null
  }
  const listDeployments = () => (listSecrets() ? json(['deployments', 'list']) : [])
  const hasKey = listSecrets()?.includes('ADMIN_KEY')
  const deployments = listDeployments()
  const bindings = (deployments.at(-1)?.versions ?? []).flatMap((version) => json(['versions', 'view', version.version_id]).resources.bindings)

  // Otherwise the deploy would replace what has your data with something new and empty.
  const differences = bindings.flatMap((binding) => {
    const [deployed, configured] = {
      d1: () => [databaseName(binding.id ?? binding.database_id), databaseName(setting(config, 'd1_databases', 'database_id', binding.name)) ?? names.database],
      r2_bucket: () => [binding.bucket_name, setting(config, 'r2_buckets', 'bucket_name', binding.name)],
      kv_namespace: () => [binding.namespace_id, setting(config, 'kv_namespaces', 'id', binding.name) ?? binding.namespace_id],
      queue: () => [binding.queue_name, setting(config, 'queues.producers', 'queue', binding.name)],
      vectorize: () => [binding.index_name, setting(config, 'vectorize', 'index_name', binding.name)],
    }[binding.type]?.() ?? []
    return deployed === configured ? [] : [`  ${binding.name}: ${deployed} is deployed, ${configured ?? 'nothing'} is in wrangler.toml`]
  })
  if (differences.length) {
    throw new SetupError(`Your deployment uses other storage than wrangler.toml names. Nothing was changed.\n${differences.join('\n')}\nPut the names that you use in wrangler.toml, then run "npm run setup" again.`)
  }

  log('Search indexes')
  const indexes = new Set(json(['vectorize', 'list']).map((index) => index.name))
  for (const { binding, dimensions, metadata } of INDEXES) {
    const name = setting(config, 'vectorize', 'index_name', binding)
    if (!indexes.has(name)) must(['vectorize', 'create', name, `--dimensions=${dimensions}`, '--metric=cosine'])
    // Before any vector is stored: Vectorize leaves older ones out of a metadata index.
    const existing = json(['vectorize', 'list-metadata-index', name]).map((index) => index.propertyName)
    for (const [property, type] of Object.entries(metadata)) {
      if (existing.includes(property)) continue
      must(['vectorize', 'create-metadata-index', name, `--property-name=${property}`, `--type=${type}`])
      if (indexes.has(name) && binding === 'CONVERSATION_INDEX') log(`If conversations are already in the index ${name}, filters by ${property} will leave them out. Open an issue before you try to fix that: https://github.com/Stackbilt-dev/mindspring/issues`)
    }
  }

  log('File storage and queues')
  if (!run(['r2', 'bucket', 'info', names.bucket, '--json']).ok) must(['r2', 'bucket', 'create', names.bucket])
  for (const queue of [names.queue, names.failed]) if (!run(['queues', 'info', queue]).ok) must(['queues', 'create', queue])

  log('Database. If there are updates for it, MindSpring may not answer for a moment.')
  // With an ID in wrangler.toml, Wrangler uses that database, whatever the name says.
  const hasDatabase = setting(config, 'd1_databases', 'database_id') || databases.some((database) => database.name === names.database)
  if (!hasDatabase) must(['d1', 'create', names.database])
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

  // Wrangler keeps the namespace that is deployed, whatever its name is. If there is none, it needs an ID.
  const keepsNamespace = bindings.some((binding) => binding.type === 'kv_namespace' && binding.name === 'KV') || setting(config, 'kv_namespaces', 'id')
  const deployConfig = keepsNamespace ? config : withNamespace(config, findNamespace())
  const deploy = (secret) => {
    withFiles({ secrets: JSON.stringify(secret), config: deployConfig }, (files) => {
      must(['deploy', '--config', files.config, '--secrets-file', files.secrets], { show: true })
    })
    // Wrangler also ends without an error when a question is answered with no.
    const before = deployments.map((deployment) => deployment.id)
    if (listDeployments().every((deployment) => before.includes(deployment.id))) throw new SetupError('Nothing was deployed. Run "npm run setup" again when you want to.')
  }

  if (hasKey) {
    log('Deploying. Your admin key stays the same. To replace it, run "npx wrangler secret put ADMIN_KEY".')
    deploy({})
    return
  }
  const key = `ms_${randomBytes(32).toString('hex')}`
  // Before the deploy, because the key can be in use even if a later step of it fails.
  log(`Your admin key. It is not shown again, so store it in a password manager now:\n\n  ${key}\n`)
  log('Deploying')
  try {
    deploy({ ADMIN_KEY: key })
  } catch (err) {
    if (err instanceof SetupError) err.message += '\n\nForget the admin key above if the next run shows another one.'
    throw err
  }
  log('Done. Open the address above, go to Settings and enter the admin key.')
}

/** A text value from wrangler.toml, from the first [[section]] or the one with this binding. */
export function setting(config, section, key, binding) {
  const value = (text, name) => text.match(new RegExp(`^\\s*${name}\\s*=\\s*"([^"]*)"`, 'm'))?.[1]
  const sections = config.split(/^(?=\s*\[)/m).filter((text) => text.trimStart().startsWith(`[[${section}]]`))
  const found = binding ? sections.find((text) => value(text, 'binding') === binding) : sections[0]
  return found && value(found, key)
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

// Node resolves links for the module, but not for the argument.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const config = readFileSync(join(root, 'wrangler.toml'), 'utf8').replaceAll('\r\n', '\n')
    setup({ run: runWrangler, log: (text) => console.log(`\n${text}`), config, withFiles: withTemporaryFiles })
  } catch (err) {
    if (!(err instanceof SetupError)) throw err
    console.error(`\n${err.message}`)
    process.exitCode = 1
  }
}
