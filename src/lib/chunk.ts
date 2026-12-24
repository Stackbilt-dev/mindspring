import type { ExtractedMessage } from './extract'

/** A piece of a conversation that gets one vector. */
export interface Chunk {
  first_position: number
  last_position: number
  text: string
}

const MAX_CHUNK_CHARS = 1500
const OVERLAP_CHARS = 200

/**
 * One chunk per exchange: a user message and the replies to it. Mixing exchanges
 * in one vector makes each harder to find (docs/design/conversation-storage.md).
 * A longer exchange becomes several overlapping chunks.
 */
export function chunkMessages(messages: ExtractedMessage[]): Chunk[] {
  const exchanges: ExtractedMessage[][] = []
  for (const message of messages) {
    const current = exchanges[exchanges.length - 1]
    const startsExchange = message.role === 'user' && current?.some((m) => m.role !== 'user')
    if (!current || startsExchange) exchanges.push([message])
    else current.push(message)
  }
  return exchanges.flatMap(splitExchange)
}

function splitExchange(messages: ExtractedMessage[]): Chunk[] {
  const starts: number[] = []
  let text = ''
  for (const message of messages) {
    if (text) text += '\n'
    starts.push(text.length)
    text += `${message.role}: ${message.text}`
  }
  /** Position of the message that holds a character. */
  const positionAt = (index: number) =>
    messages[starts.filter((start) => start <= index).length - 1].position

  const chunks: Chunk[] = []
  let start = 0
  while (true) {
    const end = cutPoint(text, start)
    chunks.push({
      first_position: positionAt(start),
      last_position: positionAt(end - 1),
      text: text.slice(start, end),
    })
    if (end === text.length) return chunks
    start = avoidSplitPair(text, end - OVERLAP_CHARS)
  }
}

/** The end of the chunk that begins at `start`: after a space or line if one is near. */
function cutPoint(text: string, start: number): number {
  const limit = start + MAX_CHUNK_CHARS
  if (limit >= text.length) return text.length
  const tail = text.slice(limit - OVERLAP_CHARS, limit)
  const space = Math.max(tail.lastIndexOf(' '), tail.lastIndexOf('\n'))
  return space >= 0 ? limit - OVERLAP_CHARS + space + 1 : avoidSplitPair(text, limit)
}

/** Move an index off the middle of a character that takes two code units. */
export function avoidSplitPair(text: string, index: number): number {
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index
}
