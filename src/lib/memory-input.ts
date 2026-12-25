/** What a writer may send to save a memory, checked. REST and MCP use the same rules. */

export const KINDS = ['fact', 'log', 'document'] as const
export type MemoryKind = (typeof KINDS)[number]

export interface MemoryInput {
  text: string
  kind: MemoryKind
  namespace: string
  key: string | null
  title: string
  origin: string | null
}

/** Its message is written for the agent that made the call. */
export class MemoryInputError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid_input' | 'contains_key' = 'invalid_input'
  ) {
    super(message)
  }
}

const MAX_FACT = 1_000
const MAX_TEXT = 200_000
const NAMESPACE = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** MindSpring's own entries go here. No search finds them that does not name it. */
export const RESERVED_NAMESPACE = 'mindspring'
const FIELDS = ['text', 'kind', 'namespace', 'key', 'title', 'origin']

const count = (n: number) => n.toLocaleString('en-US')

export function parseNamespace(value: unknown): string {
  if (typeof value === 'string' && NAMESPACE.test(value)) return value
  throw new MemoryInputError('`namespace` needs 1 to 64 lowercase letters, digits, dots, dashes or underscores, and starts with a letter or digit.')
}

/** `apiKey` is the key of the request, which must not end up in a memory. */
export function parseMemory(body: unknown, apiKey: string): MemoryInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new MemoryInputError('Send a JSON object with `text`.')
  const fields = body as Record<string, unknown>
  // A misspelled `key` would otherwise pile up entries instead of replacing one.
  const unknown = Object.keys(fields).find((name) => !FIELDS.includes(name))
  if (unknown !== undefined) throw new MemoryInputError(`There is no field \`${unknown.slice(0, 50)}\`. The fields are: ${FIELDS.join(', ')}.`)

  const optional = (name: string, max: number): string | null => {
    const value = fields[name] ?? ''
    if (typeof value !== 'string') throw new MemoryInputError(`\`${name}\` has to be text.`)
    const trimmed = value.trim()
    if (trimmed.length > max) throw new MemoryInputError(`\`${name}\` has ${count(trimmed.length)} characters. It holds at most ${max}.`)
    return trimmed || null
  }

  const { text, kind = 'fact', namespace = 'default' } = fields
  if (typeof text !== 'string' || !text.trim()) throw new MemoryInputError('`text` is required: what a later session should know.')
  if (!KINDS.includes(kind as MemoryKind)) throw new MemoryInputError(`\`kind\` has to be one of: ${KINDS.join(', ')}.`)
  if (kind === 'fact' && text.length > MAX_FACT) {
    throw new MemoryInputError(`\`text\` has ${count(text.length)} characters. A fact holds at most ${count(MAX_FACT)}: shorten it, or save it with kind \`document\`.`)
  }
  if (text.length > MAX_TEXT) throw new MemoryInputError(`\`text\` has ${count(text.length)} characters. It holds at most ${count(MAX_TEXT)}: save it in parts.`)

  const input: MemoryInput = {
    text,
    kind: kind as MemoryKind,
    namespace: parseNamespace(namespace),
    key: optional('key', 120),
    title: optional('title', 200) ?? '',
    origin: optional('origin', 300),
  }
  if (input.namespace === RESERVED_NAMESPACE) throw new MemoryInputError(`The namespace \`${RESERVED_NAMESPACE}\` is reserved. Choose another one.`)
  // An empty key is more likely a mistake than a wish for no key.
  if (fields.key !== undefined && fields.key !== null && !input.key) throw new MemoryInputError('`key` is empty. Leave it out, or give the entry a name.')

  const values = Object.values(input).filter((value): value is string => typeof value === 'string')
  if (values.some((value) => value.includes('\0'))) throw new MemoryInputError('The text contains a NUL character. Remove it.')
  if (values.some((value) => value.includes(apiKey))) {
    throw new MemoryInputError('The text contains the API key of this connection. Nothing was saved.', 'contains_key')
  }
  return input
}
