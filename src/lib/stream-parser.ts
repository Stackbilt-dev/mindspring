import { UnusableFileError } from './import-report'

/**
 * Streaming parsers for large conversation files.
 *
 * They yield the top-level items of a JSON array, a JSON object (its values) or
 * an NDJSON file one at a time, so memory holds about one item and not the file.
 * They work on bytes: every character that matters here is ASCII, and in UTF-8
 * the bytes of other characters are never in the ASCII range. That makes each
 * position a byte offset, where a later run can start reading.
 */

/** Where to continue: pass it back with a stream that starts at `offset`. */
export interface ParsePosition {
  offset: number
  index: number
  root: 'array' | 'object' | null
}

export interface ParsedItem {
  index: number
  /** The item, or the reason it could not be read. */
  value: { item: unknown } | { error: Error }
  next: ParsePosition
}

const START: ParsePosition = { offset: 0, index: 0, root: null }

const QUOTE = 0x22
const BACKSLASH = 0x5c
const COMMA = 0x2c
const COLON = 0x3a
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const NEWLINE = 0x0a

const isSpace = (byte: number) => byte === 0x20 || byte === NEWLINE || byte === 0x0d || byte === 0x09
const isByteOrderMark = (byte: number) => byte === 0xef || byte === 0xbb || byte === 0xbf

export async function* parseJsonItems(
  stream: ReadableStream<Uint8Array>,
  from: ParsePosition = START
): AsyncGenerator<ParsedItem> {
  let { index, root } = from
  let depth = 0
  let inString = false
  let escaped = false
  let inKey = root === 'object' // Between an item and the next key's colon
  let closed = false // The root has ended
  const pending = new PendingItem()

  for await (const { chunk, base } of readChunks(stream, from.offset)) {
    pending.nextChunk(chunk)
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]

      if (root === null) {
        if (isSpace(byte) || (base + i < 3 && isByteOrderMark(byte))) continue
        if (byte !== OPEN_BRACKET && byte !== OPEN_BRACE) {
          throw new UnusableFileError('This file is not a JSON array or object.')
        }
        root = byte === OPEN_BRACKET ? 'array' : 'object'
        inKey = root === 'object'
        continue
      }

      if (closed) {
        if (isSpace(byte)) continue
        const error = new Error('There is more after the end of the JSON')
        yield { index, value: { error }, next: { offset: from.offset, index: index + 1, root } }
        return
      }

      if (inString) {
        if (escaped) escaped = false
        else if (byte === BACKSLASH) escaped = true
        else if (byte === QUOTE) inString = false
        continue
      }
      if (byte === QUOTE) {
        inString = true
        if (!inKey) pending.start(i)
        continue
      }
      if (inKey) {
        if (byte === COLON) inKey = false
        else if (byte === CLOSE_BRACE) closed = true
        continue
      }

      const opens = byte === OPEN_BRACE || byte === OPEN_BRACKET
      const closes = byte === CLOSE_BRACE || byte === CLOSE_BRACKET
      if (opens) depth++
      const endsRoot = closes && depth === 0
      if (closes && !endsRoot) depth--

      const endsItem = depth === 0 && closes && !endsRoot
      if (endsItem || endsRoot || (byte === COMMA && depth === 0)) {
        const value = pending.take(endsItem ? i + 1 : i)
        inKey = root === 'object'
        // After an item's own bracket, the comma or the root's end takes nothing.
        if (value) {
          yield { index, value, next: { offset: base + i + (endsRoot ? 0 : 1), index: index + 1, root } }
          index++
        }
        if (endsRoot) closed = true
      } else if (depth > 0 || !isSpace(byte)) {
        pending.start(i)
      }
    }
    pending.endChunk()
  }

  if (root !== null && !closed) {
    const error = new Error('The file ends early, so its last item may be missing')
    yield { index, value: { error }, next: { offset: from.offset, index: index + (pending.empty ? 0 : 1), root } }
  }
}

export async function* parseNdjsonItems(
  stream: ReadableStream<Uint8Array>,
  from: ParsePosition = START
): AsyncGenerator<ParsedItem> {
  let { index } = from
  let end = from.offset
  const pending = new PendingItem()

  for await (const { chunk, base } of readChunks(stream, from.offset)) {
    pending.nextChunk(chunk)
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== NEWLINE) {
        if (!isSpace(chunk[i])) pending.start(i)
        continue
      }
      const value = pending.take(i)
      if (value) yield { index, value, next: { offset: base + i + 1, index: ++index, root: null } }
    }
    pending.endChunk()
    end = base + chunk.length
  }
  const value = pending.take(0)
  if (value) yield { index, value, next: { offset: end, index: index + 1, root: null } }
}

/** The bytes of the item being read, which can span chunks. */
class PendingItem {
  private parts: Uint8Array[] = []
  private chunk: Uint8Array = new Uint8Array()
  private from = -1

  get empty(): boolean {
    return this.from < 0 && this.parts.length === 0
  }

  nextChunk(chunk: Uint8Array): void {
    this.chunk = chunk
    if (this.parts.length > 0) this.from = 0
  }

  start(at: number): void {
    if (this.from < 0) this.from = at
  }

  endChunk(): void {
    if (this.from >= 0) this.parts.push(this.chunk.subarray(this.from))
    this.from = -1
  }

  /** Parse what was read up to `end` of the current chunk, or null if there is nothing. */
  take(end: number): ParsedItem['value'] | null {
    if (this.empty) return null
    const decoder = new TextDecoder()
    let text = ''
    for (const part of this.parts) text += decoder.decode(part, { stream: true })
    if (this.from >= 0) text += decoder.decode(this.chunk.subarray(this.from, end), { stream: true })
    text += decoder.decode()
    this.parts = []
    this.from = -1
    try {
      return { item: JSON.parse(text) }
    } catch (err) {
      return { error: err instanceof Error ? err : new Error(String(err)) }
    }
  }
}

async function* readChunks(
  stream: ReadableStream<Uint8Array>,
  offset: number
): AsyncGenerator<{ chunk: Uint8Array; base: number }> {
  const reader = stream.getReader()
  let base = offset
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      yield { chunk: value, base }
      base += value.length
    }
  } finally {
    await reader.cancel()
  }
}
