/**
 * Tests for the streaming JSON parser.
 *
 * Run with: npx vitest run
 *
 * Validates correct behavior for:
 *   - JSON arrays (ChatGPT export format)
 *   - JSON objects (some Claude export formats)
 *   - Resuming from the position of any item
 *   - Whitespace and formatting variations
 *   - Edge cases: empty files, single items, nested deep objects
 */

import { describe, it, expect } from 'vitest'
import { parseJsonItems, parseNdjsonItems, type ParsedItem } from '../stream-parser'

type Item = Record<string, unknown>

/** Collects items through callbacks. */
async function streamParseJSON(
  stream: ReadableStream<Uint8Array>,
  callbacks: { onItem(item: Item): Promise<void>; onEnd(total: number): Promise<void>; onError?(e: Error, raw: string, index: number): void }
) {
  let total = 0
  for await (const { index, value, next } of parseJsonItems(stream)) {
    total = next.index
    if ('error' in value) callbacks.onError?.(value.error, '', index)
    else await callbacks.onItem(value.item as Item)
  }
  await callbacks.onEnd(total)
}

async function collect(items: AsyncIterable<ParsedItem>) {
  const all: ParsedItem[] = []
  for await (const item of items) all.push(item)
  return all
}

/** Helper: convert a string to a ReadableStream of Uint8Array chunks. */
function stringToStream(
  input: string,
  chunkSize: number = 64
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(input)

  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize))
      }
      controller.close()
    },
  })
}

describe('streamParseJSON', () => {
  it('parses a JSON array of objects', async () => {
    const json = JSON.stringify([
      { id: '1', title: 'First' },
      { id: '2', title: 'Second' },
      { id: '3', title: 'Third' },
    ])

    const items: Array<Record<string, unknown>> = []
    let endTotal = 0

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd(total) {
        endTotal = total
      },
    })

    expect(items).toHaveLength(3)
    expect(items[0]).toEqual({ id: '1', title: 'First' })
    expect(items[2]).toEqual({ id: '3', title: 'Third' })
    expect(endTotal).toBe(3)
  })

  it('parses a JSON object (values as items)', async () => {
    const json = JSON.stringify({
      conv1: { id: '1', title: 'Alpha' },
      conv2: { id: '2', title: 'Beta' },
    })

    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({ id: '1', title: 'Alpha' })
    expect(items[1]).toEqual({ id: '2', title: 'Beta' })
  })

  it('handles strings with special characters', async () => {
    const json = JSON.stringify([
      {
        id: '1',
        title: 'Has "quotes" and {braces}',
        content: 'Line 1\nLine 2\\backslash',
      },
      {
        id: '2',
        title: 'Nested [brackets] and : colons',
      },
    ])

    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(2)
    expect(items[0].title).toBe('Has "quotes" and {braces}')
    expect(items[0].content).toBe('Line 1\nLine 2\\backslash')
  })

  it('handles deeply nested objects', async () => {
    const conv = {
      id: '1',
      mapping: {
        node1: {
          message: {
            author: { role: 'user' },
            content: { parts: ['Hello world'] },
          },
        },
      },
    }
    const json = JSON.stringify([conv])

    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(1)
    expect(items[0]).toEqual(conv)
  })

  it('handles pretty-printed JSON with whitespace', async () => {
    const json = JSON.stringify(
      [
        { id: '1', title: 'One' },
        { id: '2', title: 'Two' },
      ],
      null,
      2
    )

    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(2)
  })

  it('handles empty array', async () => {
    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream('[]'), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(0)
  })

  it('handles single-item array', async () => {
    const json = JSON.stringify([{ id: 'only' }])
    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(1)
    expect(items[0].id).toBe('only')
  })

  it('works with very small stream chunks (1 byte at a time)', async () => {
    const json = JSON.stringify([
      { id: '1' },
      { id: '2' },
    ])

    const items: Array<Record<string, unknown>> = []

    await streamParseJSON(stringToStream(json, 1), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
    })

    expect(items).toHaveLength(2)
  })

  it('reports parse errors without crashing', async () => {
    // Deliberately malformed: one item has a trailing comma issue
    // but we wrap items individually, so this tests the error callback
    const json = '[{"id":"1"},INVALID,{"id":"3"}]'

    const items: Array<Record<string, unknown>> = []
    const errors: Array<{ index: number }> = []

    await streamParseJSON(stringToStream(json), {
      async onItem(item) {
        items.push(item)
      },
      async onEnd() {},
      onError(_err, _raw, index) {
        errors.push({ index })
      },
    })

    // Should get item 1 and item 3; INVALID triggers error
    expect(items).toHaveLength(2)
    expect(items[0].id).toBe('1')
    expect(items[1].id).toBe('3')
    expect(errors).toHaveLength(1)
  })
})

describe('resuming', () => {
  const plants = [{ id: '1', t: 'Tomate 🍅 größer' }, { id: '2', nested: { a: ['}', ']', '"', '\\'] } }, { id: '3', t: '庭' }]
  const files = {
    array: [JSON.stringify(plants, null, 1), parseJsonItems],
    object: [JSON.stringify({ 'a: "ü"': plants[0], b: plants[1], '}': plants[2] }), parseJsonItems],
    'array with a byte order mark': ['\uFEFF' + JSON.stringify(plants), parseJsonItems],
    ndjson: [plants.map((p) => JSON.stringify(p)).join('\r\n\n') + '\n', parseNdjsonItems],
    'ndjson without a last newline': [plants.map((p) => JSON.stringify(p)).join('\n'), parseNdjsonItems],
  } as const

  it.each(Object.entries(files))('continues an %s from every item, at every chunk size', async (_name, [file, parse]) => {
    const bytes = new TextEncoder().encode(file)
    for (const size of [1, 2, 7, 1000]) {
      const all = await collect(parse(stringToStream(file, size)))
      expect(all.map(({ value }) => value)).toEqual(plants.map((item) => ({ item })))
      expect(all.map(({ index }) => index)).toEqual([0, 1, 2])
      for (const { next } of all) {
        const rest = new Response(bytes.slice(next.offset)).body as ReadableStream<Uint8Array>
        expect(await collect(parse(rest, next))).toEqual(all.slice(next.index))
      }
    }
  })

  it('refuses a file that is not a JSON array or object', async () => {
    await expect(collect(parseJsonItems(stringToStream('PK\u0003\u0004')))).rejects.toThrow('not a JSON array or object')
  })
})
