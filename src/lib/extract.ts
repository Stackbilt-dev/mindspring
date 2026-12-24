import {
  isObject,
  readClaudeContent,
  readGptContent,
  type Json,
  type MessageContent,
  type MessageSkipReason,
} from './message-content'

/** One message as the user saw it. */
export interface ExtractedMessage {
  id: string
  role: string
  text: string
  /** Seconds since 1970, or null when the export has no time for it. */
  create_time: number | null
  /** Place in the conversation, counted from 0. */
  position: number
}

export interface ExtractedConversation {
  /** Null when the export has none. */
  id: string | null
  title: string
  source: 'gpt' | 'claude'
  /** Seconds since 1970, or null when neither the export nor any message has a time. */
  create_time: number | null
  update_time: number
  messages: ExtractedMessage[]
  /** Messages, or parts of them, that are not in `messages`, by reason. */
  skipped: Partial<Record<MessageSkipReason, number>>
}

interface RawMessage {
  id: unknown
  role: unknown
  time: number | null
  content: MessageContent
}

/**
 * Read one exported conversation: ChatGPT (`mapping`), Claude
 * (`chat_messages`) or an AEGIS thread (`messages`).
 *
 * Returns null when the item is none of these. A conversation without any text
 * comes back with no messages, so the caller can report it.
 */
export function extractConversation(item: unknown): ExtractedConversation | null {
  if (!isObject(item)) return null

  const skipped: ExtractedConversation['skipped'] = {}
  const skip = (reason: MessageSkipReason) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1
  }

  const objects = (entries: unknown[]) =>
    entries.filter((entry): entry is Json => {
      if (!isObject(entry)) skip('unsupported_content')
      return isObject(entry)
    })

  let source: ExtractedConversation['source'] = 'gpt'
  let raw: RawMessage[]
  if (isObject(item.mapping)) {
    raw = keptBranch(item.mapping, item.current_node, () => skip('other_branch')).map(readGptMessage)
  } else if (Array.isArray(item.chat_messages)) {
    source = 'claude'
    raw = objects(item.chat_messages).map(readClaudeMessage)
  } else if (Array.isArray(item.messages)) {
    raw = objects(item.messages).map(readGptMessage)
  } else {
    return null
  }

  const messages: ExtractedMessage[] = []
  for (const { id, role, time, content } of raw) {
    content.leftOut.forEach(skip)
    if (!content.text) {
      if (content.leftOut.length === 0) skip('empty')
      continue
    }
    const position = messages.length
    messages.push({
      id: typeof id === 'string' && id ? id : `message-${position}`,
      role: role === 'human' ? 'user' : typeof role === 'string' && role ? role : 'unknown',
      text: content.text,
      create_time: time,
      position,
    })
  }

  const created = readTime(item.create_time ?? item.created_at)
  const times = messages.map((message) => message.create_time).filter((time) => time !== null)
  return {
    id: firstText(item.id, item.uuid, item.conversation_id) ?? null,
    title: firstText(item.title, item.name) ?? 'Untitled Conversation',
    source,
    create_time: created ?? (times.length > 0 ? times.reduce((a, b) => Math.min(a, b)) : null),
    // Not "now": an old export without times must not look like the newest version.
    update_time:
      readTime(item.update_time ?? item.updated_at) ?? times.reduce((a, b) => Math.max(a, b), created ?? 0),
    messages,
    skipped,
  }
}

/** The whole conversation as text: title, then one block per message. */
export function conversationText({
  title,
  messages,
}: {
  title: string
  messages: Array<{ role: string; text: string }>
}): string {
  return `Title: ${title}\n\n${messages.map((m) => `${m.role}: ${m.text}`).join('\n')}`
}

/**
 * ChatGPT keeps every edited prompt and regenerated reply as a branch.
 * `current_node` is the end of the branch the user kept: follow it up through
 * `parent`. When nothing is said on that branch, take the newest one. Calls
 * `onOther` for each message on another branch.
 */
function keptBranch(mapping: Json, currentNode: unknown, onOther: () => void): Json[] {
  const nodes = new Map(
    Object.entries(mapping).filter((entry): entry is [string, Json] => isObject(entry[1]))
  )
  const parentOf = (id: string): string | null => {
    const parent = nodes.get(id)?.parent
    return typeof parent === 'string' ? parent : null
  }
  const messagesOf = (ids: Iterable<string>): Json[] =>
    [...ids].map((id) => nodes.get(id)?.message).filter(isObject)

  // Without any links there are no branches to tell apart.
  if (![...nodes.keys()].some(parentOf)) return messagesOf(nodes.keys())

  const branchTo = (leaf: unknown): Set<string> => {
    const ids = new Set<string>()
    let id = typeof leaf === 'string' ? leaf : null
    while (id !== null && nodes.has(id) && !ids.has(id)) {
      ids.add(id)
      id = parentOf(id)
    }
    return ids
  }
  const isSaid = (message: Json) => {
    const { role, content } = readGptMessage(message)
    return (role === 'user' || role === 'assistant') && content.text !== ''
  }
  let branch = branchTo(currentNode)
  if (!messagesOf(branch).some(isSaid)) {
    const others = newestLeaves(nodes, parentOf).map(branchTo)
    branch = others.find((ids) => messagesOf(ids).some(isSaid)) ?? (branch.size > 0 ? branch : (others[0] ?? branch))
  }

  messagesOf([...nodes.keys()].filter((key) => !branch.has(key))).forEach(onOther)
  return messagesOf([...branch].reverse())
}

/** The ends of all branches, newest first. In a cycle every node counts as one. */
function newestLeaves(nodes: Map<string, Json>, parentOf: (id: string) => string | null): string[] {
  const parents = new Set([...nodes.keys()].map(parentOf))
  const leaves = [...nodes.keys()].filter((id) => !parents.has(id))
  const timeOf = (id: string) => {
    const message = nodes.get(id)?.message
    return (isObject(message) ? readTime(message.create_time) : null) ?? 0
  }
  return (leaves.length > 0 ? leaves : [...nodes.keys()]).reverse().sort((a, b) => timeOf(b) - timeOf(a))
}

function readGptMessage(message: Json): RawMessage {
  return {
    id: message.id,
    role: isObject(message.author) ? message.author.role : message.role,
    time: readTime(message.create_time),
    content: readGptContent(message),
  }
}

function readClaudeMessage(message: Json): RawMessage {
  return {
    id: message.uuid,
    role: message.sender,
    time: readTime(message.created_at),
    content: readClaudeContent(message),
  }
}

/** Seconds since 1970 from a number of seconds or an ISO date. */
function readTime(value: unknown): number | null {
  const seconds =
    typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) / 1000 : NaN
  return Number.isFinite(seconds) ? seconds : null
}

function firstText(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value !== '')
}
