import { describe, expect, it } from 'vitest'
import { conversationText, extractConversation } from '../extract'

describe('extractConversation', () => {
  it('returns messages with id, role, text, time and position', () => {
    const conversation = extractConversation({
      uuid: 'c1',
      name: 'Garden',
      created_at: '2026-01-01T00:00:00Z',
      chat_messages: [
        { uuid: 'm1', sender: 'human', text: 'When?', created_at: '2026-01-01T00:00:01Z' },
        { uuid: 'm2', sender: 'assistant', text: '' },
        { sender: 'assistant', text: 'In May.', created_at: 'not a date' },
      ],
    })
    const start = Date.parse('2026-01-01T00:00:00Z') / 1000
    expect(conversation).toEqual({
      id: 'c1',
      title: 'Garden',
      source: 'claude',
      create_time: start,
      update_time: start + 1,
      messages: [
        { id: 'm1', role: 'user', text: 'When?', create_time: start + 1, position: 0 },
        { id: 'message-1', role: 'assistant', text: 'In May.', create_time: null, position: 1 },
      ],
      skipped: { empty: 1 },
    })
  })

  it('supports AEGIS NDJSON thread format with messages[]', () => {
    const conversation = extractConversation({
      id: 'thread-1',
      title: 'Thread One',
      create_time: 1710000000,
      messages: [
        { author: { role: 'user' }, content: { parts: ['How should we structure', 'the ingest path?'] } },
        { author: { role: 'assistant' }, content: { parts: ['Use NDJSON and queue checkpointing.'] } },
      ],
    })
    expect(conversation?.source).toBe('gpt')
    expect(conversationText(conversation!)).toBe(
      'Title: Thread One\n\nuser: How should we structure\nthe ingest path?\nassistant: Use NDJSON and queue checkpointing.'
    )
  })

  it.each([[null], [7], ['text'], [[]], [{}], [{ mapping: 'x' }], [{ chat_messages: {} }], [{ messages: null }]])(
    'does not recognize %j',
    (item) => expect(extractConversation(item)).toBeNull()
  )

  it('takes the newest branch when the current one has nothing said in it', () => {
    const said = (id: string, parent: string | null, role: string, text: string, time: number) => ({
      parent, message: { id, author: { role }, content: { parts: [text] }, create_time: time },
    })
    const mapping = {
      root: { parent: null, message: null },
      system: said('system', 'root', 'system', '', 0),
      q: said('q', 'system', 'user', 'Question', 1),
      old: said('old', 'q', 'assistant', 'Old answer', 2),
      new: said('new', 'q', 'assistant', 'New answer', 3),
    }
    const empty = { ...mapping, blank: said('blank', 'root', 'user', '', 9), late: said('late', 'root', 'system', 'Setup', 10) }
    for (const current_node of ['root', 'system', 'blank', 'late', undefined]) {
      const conversation = extractConversation({ id: 'x', mapping: empty, current_node })
      expect(conversation?.messages.map((m) => m.text)).toEqual(['Question', 'New answer'])
    }
    expect(extractConversation({ id: 'x', mapping, current_node: 'old' })?.messages.at(-1)?.text).toBe('Old answer')
  })

  it('survives malformed nodes and messages', () => {
    const mapping = { a: null, b: { parent: 'a', message: 5 }, c: { parent: 'b', message: { content: 'text' } } }
    expect(extractConversation({ id: 'x', mapping, current_node: 'c' })?.messages.map((m) => m.text)).toEqual(['text'])
    const odd = [null, 3, { sender: 5, text: 9, content: [null, 'x'], attachments: 'y', files: [null] }]
    expect(extractConversation({ uuid: 'x', chat_messages: odd })?.messages).toEqual([])
  })
})
