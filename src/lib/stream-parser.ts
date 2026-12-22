import { UnusableFileError } from './import-report'

/**
 * Streaming JSON parser for large conversation files.
 *
 * Extracts top-level items from JSON arrays or objects without
 * loading the entire file into memory. Designed for Cloudflare
 * Workers' 128MB memory ceiling.
 *
 * Supports two formats:
 *   - Array:  [{conv1}, {conv2}, ...]
 *   - Object: {"key1": {conv1}, "key2": {conv2}, ...}
 *
 * Strategy: read chunks from a ReadableStream, track bracket depth
 * to isolate complete top-level JSON objects, parse each individually.
 * Peak memory is ~2x the largest single conversation object, not the
 * full file.
 */

export interface StreamParserCallbacks {
  /** Called for each complete top-level item parsed from the stream. */
  onItem: (item: Record<string, unknown>, index: number) => Promise<void>
  /** Called when parsing is complete. */
  onEnd: (totalItems: number) => Promise<void>
  /** Called on recoverable parse errors (skipped items). */
  onError?: (error: Error, rawChunk: string, index: number) => void
}

type RootType = 'array' | 'object' | null

/**
 * Stream-parse a ReadableStream of JSON bytes, yielding top-level items.
 *
 * This is the edge-native equivalent of Python's ijson. No dependencies.
 */
export async function streamParseJSON(
  stream: ReadableStream<Uint8Array>,
  callbacks: StreamParserCallbacks
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()

  let rootType: RootType = null
  let depth = 0
  let inString = false
  let escaped = false
  let itemBuffer = ''
  let itemIndex = 0
  let closed = false // true once the root container has ended
  let extra = false // true once something follows it

  // Characters we need to skip between items at the root level of an object:
  // the "key": portion before each value
  let skipUntilValue = false

  /** Parse and hand over the buffered item, if there is one. */
  async function flushItem(): Promise<void> {
    const raw = itemBuffer.trim()
    itemBuffer = ''
    if (!raw) return
    const index = itemIndex++
    let item: Record<string, unknown>
    try {
      item = JSON.parse(raw)
    } catch (err) {
      callbacks.onError?.(toError(err), raw.slice(0, 200), index)
      return
    }
    // Outside the try: a failure to store an item is not a parse error, and
    // has to stop the import so that it is retried.
    await callbacks.onItem(item, index)
  }

  try {
    while (!extra) {
      const { done, value } = await reader.read()
      if (done) break

      const chunk = decoder.decode(value, { stream: true })

      for (let i = 0; i < chunk.length; i++) {
        const char = chunk[i]

        if (closed) {
          if (isWhitespace(char)) continue
          extra = true
          break
        }

        // Detect root container type from the first structural char
        if (rootType === null) {
          if (char === '[') {
            rootType = 'array'
            continue
          } else if (char === '{') {
            rootType = 'object'
            skipUntilValue = true
            continue
          } else if (isWhitespace(char)) {
            continue
          } else {
            throw new UnusableFileError('This file is not a JSON array or object.')
          }
        }

        // Root-level object: skip "key": to get to the value
        if (rootType === 'object' && skipUntilValue && depth === 0) {
          // A key can itself contain ':' or '}', so track its quotes.
          if (inString) {
            if (escaped) escaped = false
            else if (char === '\\') escaped = true
            else if (char === '"') inString = false
          } else if (char === '"') {
            inString = true
          } else if (char === ':') {
            skipUntilValue = false
          } else if (char === '}') {
            closed = true
          }
          continue
        }

        // Handle string state (track whether we're inside a JSON string)
        if (inString) {
          itemBuffer += char
          if (escaped) {
            escaped = false
          } else if (char === '\\') {
            escaped = true
          } else if (char === '"') {
            inString = false
          }
          continue
        }

        // Outside of strings: structural characters
        if (char === '"') {
          inString = true
          itemBuffer += char
          continue
        }

        if (char === '{' || char === '[') {
          depth++
          itemBuffer += char
          continue
        }

        if (char === '}' || char === ']') {
          // Closing the root container
          if (depth === 0) {
            // We're done — this is the final ] or }
            closed = true
            await flushItem() // A bare value before the closing bracket
            continue
          }

          depth--
          itemBuffer += char

          // A complete top-level item
          if (depth === 0) {
            await flushItem()

            // In object mode, next comes another "key": value pair
            if (rootType === 'object') {
              skipUntilValue = true
            }
            continue
          }

          continue
        }

        // Comma between items at depth 0 — separator, skip it
        if (char === ',' && depth === 0) {
          // Flush any buffered primitive value (shouldn't happen for
          // conversation objects, but handle gracefully)
          await flushItem()

          if (rootType === 'object') {
            skipUntilValue = true
          }
          continue
        }

        // Whitespace at depth 0: skip (between items)
        if (depth === 0 && isWhitespace(char)) {
          continue
        }

        // Accumulate into item buffer.
        // At depth > 0 we're inside a structured item.
        // At depth 0, bare tokens (numbers, booleans, or invalid literals)
        // also accumulate so they can be flushed at the next comma or end.
        itemBuffer += char
      }
    }

    if (extra) {
      callbacks.onError?.(new Error('There is more after the end of the JSON'), '', itemIndex++)
    } else if (!closed && rootType !== null) {
      callbacks.onError?.(
        new Error('The file ends early, so its last item may be missing'),
        itemBuffer.trim().slice(0, 200),
        itemIndex
      )
      if (itemBuffer.trim()) itemIndex++
    }

    await callbacks.onEnd(itemIndex)
  } finally {
    reader.releaseLock()
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\r' || char === '\t'
}

/**
 * Convenience: collect items in batches, calling a handler for each batch.
 * This is the primary interface used by the ingestion queue consumer.
 */
export async function streamParseBatched(
  stream: ReadableStream<Uint8Array>,
  batchSize: number,
  onBatch: (
    items: Array<Record<string, unknown>>,
    batchIndex: number,
    startItemIndex: number
  ) => Promise<void>,
  onError?: (error: Error, rawChunk: string, index: number) => void
): Promise<{ totalItems: number; batchCount: number }> {
  let batch: Array<Record<string, unknown>> = []
  let batchIndex = 0
  let batchStartIndex = 0
  let totalItems = 0

  await streamParseJSON(stream, {
    async onItem(item, index) {
      batch.push(item)

      if (batch.length >= batchSize) {
        await onBatch(batch, batchIndex, batchStartIndex)
        batchIndex++
        batchStartIndex = index + 1
        batch = []
      }
    },
    async onEnd(total) {
      totalItems = total
      // Flush remaining items
      if (batch.length > 0) {
        await onBatch(batch, batchIndex, batchStartIndex)
        batchIndex++
      }
    },
    onError,
  })

  return { totalItems, batchCount: batchIndex }
}

/**
 * Stream-parse newline-delimited JSON (NDJSON), yielding parsed objects in batches.
 */
export async function streamParseNdjsonBatched(
  stream: ReadableStream<Uint8Array>,
  batchSize: number,
  onBatch: (
    items: Array<Record<string, unknown>>,
    batchIndex: number,
    startItemIndex: number
  ) => Promise<void>,
  onError?: (error: Error, rawLine: string, index: number) => void
): Promise<{ totalItems: number; batchCount: number }> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()

  let buffer = ''
  let batch: Array<Record<string, unknown>> = []
  let batchIndex = 0
  let batchStartIndex = 0
  let totalItems = 0

  async function flushLine(line: string): Promise<void> {
    const trimmed = line.trim()
    if (!trimmed) return

    const index = totalItems++
    try {
      batch.push(JSON.parse(trimmed) as Record<string, unknown>)
    } catch (err) {
      onError?.(toError(err), trimmed.slice(0, 200), index)
      return
    }

    // Outside the try, for the same reason as in streamParseJSON.
    if (batch.length >= batchSize) {
      await onBatch(batch, batchIndex, batchStartIndex)
      batchIndex++
      batchStartIndex = totalItems
      batch = []
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })

      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex)
        await flushLine(line)
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf('\n')
      }
    }

    buffer += decoder.decode()
    if (buffer.trim()) {
      await flushLine(buffer)
    }

    if (batch.length > 0) {
      await onBatch(batch, batchIndex, batchStartIndex)
      batchIndex++
    }
  } finally {
    reader.releaseLock()
  }

  return { totalItems, batchCount: batchIndex }
}
