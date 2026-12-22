/** Reads the text of one exported message, whatever content type it uses. */

export type MessageSkipReason =
  | 'empty'
  | 'hidden'
  | 'reasoning'
  | 'tool_content'
  | 'unsupported_content'
  | 'other_branch'

export type Json = Record<string, unknown>

export interface MessageContent {
  text: string
  /** One entry for each part left out. An empty message has none. */
  leftOut: MessageSkipReason[]
}

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const asText = (value: unknown): string => (typeof value === 'string' ? value : '')

function joinParts(parts: string[]): string {
  return parts.filter((part) => part.trim() !== '').join('\n')
}

/** `message.content` in a ChatGPT export, and in AEGIS threads. */
export function readGptContent(message: Json): MessageContent {
  const content = isObject(message.content) ? message.content : { text: message.content }
  const type = asText(content.content_type)
  const metadata = isObject(message.metadata) ? message.metadata : {}

  if (metadata.is_visually_hidden_from_conversation === true || type.endsWith('_editable_context')) {
    return { text: '', leftOut: ['hidden'] }
  }
  if (type === 'thoughts' || type === 'reasoning_recap') {
    return { text: '', leftOut: ['reasoning'] }
  }

  const leftOut: MessageSkipReason[] = []
  const texts: string[] = []
  if (Array.isArray(content.parts)) {
    for (const part of content.parts) {
      const text = readGptPart(part)
      if (text === null) leftOut.push('unsupported_content')
      else texts.push(text)
    }
  } else {
    // Code, tool output and quoted pages keep their text outside `parts`.
    const found = [content.text, content.result, content.summary].map(asText)
    if (joinParts(found)) texts.push(found.find((text) => text.trim() !== '')!)
    else if ([content.text, content.result].includes('')) texts.push('')
    else if (type) leftOut.push('unsupported_content')
  }
  for (const file of asArray(metadata.attachments)) {
    if (isObject(file) && !asText(file.mime_type ?? file.mimeType).startsWith('image/')) {
      texts.push(`[Attachment: ${asText(file.name) || 'unnamed'}]`)
    }
  }
  return { text: joinParts(texts), leftOut }
}

function readGptPart(part: unknown): string | null {
  if (typeof part === 'string') return part
  if (!isObject(part)) return null
  if (typeof part.text === 'string') return part.text // Voice transcripts, for one
  const type = asText(part.content_type)
  if (type.includes('image')) return '[Image]'
  if (type.includes('audio')) return '[Audio]'
  return null
}

const squash = (text: string) => text.replace(/\s+/g, ' ').trim()

/** One entry of `chat_messages` in a Claude export. */
export function readClaudeContent(message: Json): MessageContent {
  const leftOut: MessageSkipReason[] = []
  const texts: string[] = []
  const marks: string[] = []
  for (const block of asArray(message.content)) {
    if (!isObject(block)) continue
    if (block.type === 'text') texts.push(asText(block.text))
    else if (block.type === 'thinking') leftOut.push('reasoning')
    else if (block.type === 'tool_use' || block.type === 'tool_result') leftOut.push('tool_content')
    else if (block.type === 'image') marks.push('[Image]')
    else leftOut.push('unsupported_content')
  }

  // `text` usually repeats the blocks. Keep whatever only one of them has.
  const whole = asText(message.text)
  const parts = squash(texts.join(' ')).includes(squash(whole))
    ? [...texts, ...marks]
    : [whole, ...texts.filter((text) => !squash(whole).includes(squash(text))), ...marks]
  const named = new Set<string>()
  for (const file of [...asArray(message.attachments), ...asArray(message.files)]) {
    if (!isObject(file)) continue
    const name = asText(file.file_name) || 'unnamed'
    if (named.has(name) && !file.extracted_content) continue
    named.add(name)
    parts.push(`[Attachment: ${name}]`, asText(file.extracted_content))
  }
  return { text: joinParts(parts), leftOut }
}
