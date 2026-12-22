import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import wranglerToml from '../../../wrangler.toml?raw'
import worker from '../../index'
import type { IngestionMessage } from '../types'
import { d1 } from '../../../tests/d1.mjs'
import { fakeEnv, type FakeEnvOptions } from './fake-env'

type Json = Record<string, unknown>

/** Uploads one file and delivers its queue messages, each at most `deliveries` times. */
async function ingest(file: unknown, options: FakeEnvOptions & { name?: string; deliveries?: number; job?: Json; db?: Db; upload?: string } = {}) {
  const name = options.name ?? 'conversations.json'
  const upload = options.upload ?? 'u1'
  const body = typeof file === 'string' ? file : JSON.stringify(file)
  const db = options.db ?? d1()
  const fake = fakeEnv({ ...options, db: options.rows ? undefined : db, files: { 'uploads/x': body } })
  fake.kv.set(
    `upload:${upload}`,
    JSON.stringify({
      status: 'processing', r2Key: 'uploads/x', fileName: name, fileSize: body.length,
      totalConversations: null, processedConversations: 0, lastCheckpointIndex: 0,
    })
  )
  let retries = 0
  let runs = 0
  const statuses: Array<{ status: string; errorMessage?: string }> = []
  fake.sent.push((options.job as IngestionMessage) ?? { uploadId: upload, r2Key: 'uploads/x' })
  for (let next = fake.sent.shift(); next; next = fake.sent.shift()) {
    runs++
    for (let i = 0; i < (options.deliveries ?? 1); i++) {
      let retried = false
      fake.nextDelivery()
      const message = { body: structuredClone(next), attempts: i + 1, ack: () => undefined, retry: () => void (retried = true) }
      await worker.queue({ messages: [message] } as unknown as MessageBatch<IngestionMessage>, fake.env)
      statuses.push(JSON.parse(fake.kv.get(`upload:${upload}`)!))
      if (!retried) break
      retries++
    }
  }
  const status = JSON.parse(fake.kv.get(`upload:${upload}`)!)
  const conversation = (id: string) => db.sqlite.prepare('SELECT * FROM conversations WHERE id = ?').get(id)
  const messages = (id: string) =>
    db.sqlite
      .prepare('SELECT m.* FROM messages m JOIN conversations c ON c.key = m.conversation_key WHERE c.id = ? ORDER BY position, part')
      .all(id)
  const text = (id: string): string | undefined =>
    conversation(id) && messages(id).map((m) => `${m.role}: ${m.text}`).join('\n')
  return { retries, runs, statuses, status, text, conversation, messages, db, ...fake }
}
type Db = ReturnType<typeof d1>

const node = (id: string, parent: string | null, role: string, content: Json | null, extra: Json = {}) => ({
  id,
  parent,
  children: [],
  message: content && { id, author: { role }, content, create_time: 1700000000, ...extra },
})
const said = (...parts: unknown[]) => ({ content_type: 'text', parts })
const gpt = (id: string, nodes: Array<ReturnType<typeof node>>, extra: Json = {}) => ({
  id,
  title: `Chat ${id}`,
  create_time: 1700000000,
  mapping: Object.fromEntries(nodes.map((n) => [n.id, n])),
  ...extra,
})
const claude = (uuid: string, chat_messages: Json[]) => ({
  uuid, name: `Chat ${uuid}`, created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-03T00:00:00Z', chat_messages,
})
const simple = (id: string) =>
  gpt(id, [node('r', null, 'system', null), node('q', 'r', 'user', said(`Question ${id}`))], { current_node: 'q' })
const many = (count: number) => Array.from({ length: count }, (_, n) => simple(`c${n}`))

beforeEach(() => {
  for (const method of ['error', 'warn', 'log'] as const) vi.spyOn(console, method).mockImplementation(() => undefined)
})
afterEach(() => void vi.restoreAllMocks())

describe('ChatGPT messages', () => {
  it('keeps every text part and notes the image', async () => {
    const image = { content_type: 'image_asset_pointer', asset_pointer: 'file-service://x' }
    const parts = { content_type: 'multimodal_text', parts: [image, 'What plant is this?', 'It has red fruit.'] }
    const { text } = await ingest([gpt('a', [node('q', null, 'user', parts)], { current_node: 'q' })])
    expect(text('a')).toBe('user: [Image]\nWhat plant is this?\nIt has red fruit.')
  })

  it('indexes only the branch the user kept, and reports the rest', async () => {
    const nodes = [
      node('r', null, 'system', null),
      node('new', 'q', 'assistant', said('Second answer')),
      node('old', 'q', 'assistant', said('First answer')),
      node('q', 'r', 'user', said('Question')),
    ]
    const { text, status } = await ingest([gpt('a', nodes, { current_node: 'new' })])
    expect(text('a')).toBe('user: Question\nassistant: Second answer')
    expect(status.skipped.messages).toEqual({ other_branch: 1 })
  })

  it('falls back to the newest leaf when current_node is missing', async () => {
    const nodes = [
      node('q', null, 'user', said('Question')),
      node('new', 'q', 'assistant', said('Newer'), { create_time: 1700000900 }),
      node('old', 'q', 'assistant', said('Older'), { create_time: 1700000100 }),
    ]
    for (const extra of [{}, { current_node: 'gone' }, { current_node: null }]) {
      const { text } = await ingest([gpt('a', nodes, extra)])
      expect(text('a')).toContain('Newer')
      expect(text('a')).not.toContain('Older')
    }
  })

  it('survives a parent cycle and a missing parent', async () => {
    const cycle = [node('x', 'y', 'user', said('One')), node('y', 'x', 'assistant', said('Two'))]
    expect((await ingest([gpt('a', cycle, { current_node: 'y' })])).text('a')).toContain('user: One\nassistant: Two')
    expect((await ingest([gpt('a', cycle)])).text('a')).toMatch(/One|Two/)
    const orphan = [node('q', 'gone', 'user', said('Question')), node('z', 'gone', 'user', said('Lost'))]
    const res = await ingest([gpt('a', orphan, { current_node: 'q' })])
    expect(res.text('a')).toContain('Question')
    expect(res.status.skipped.messages).toEqual({ other_branch: 1 })
  })

  it('keeps every message when a mapping has no parent links', async () => {
    const flat = {
      a: { message: { author: { role: 'user' }, content: said('One') } },
      b: { message: { author: { role: 'assistant' }, content: said('Two') } },
    }
    const { text } = await ingest([{ id: 'a', title: 'Flat', mapping: flat }])
    expect(text('a')).toBe('user: One\nassistant: Two')
  })

  it('keeps tool output and code, and reports hidden, reasoning and unknown messages', async () => {
    const nodes = [
      node('s', null, 'system', said('Secret instructions'), { metadata: { is_visually_hidden_from_conversation: true } }),
      node('q', 's', 'user', said('Run it')),
      node('t', 'q', 'assistant', { content_type: 'thoughts', thoughts: [{ content: 'Hmm' }] }),
      node('c', 't', 'assistant', { content_type: 'code', text: 'print(1/0)' }),
      node('o', 'c', 'tool', { content_type: 'execution_output', text: 'ZeroDivisionError: division by zero' }),
      node('u', 'o', 'assistant', { content_type: 'hologram', data: 1 }),
      node('e', 'u', 'assistant', said('')),
    ]
    const { text, status } = await ingest([gpt('a', nodes, { current_node: 'e' })])
    expect(text('a')).toBe(
      'user: Run it\nassistant: print(1/0)\ntool: ZeroDivisionError: division by zero'
    )
    expect(status.skipped.messages).toEqual({ hidden: 1, reasoning: 1, unsupported_content: 1, empty: 1 })
  })
})

describe('other ChatGPT content', () => {
  it('reads voice, quoted pages and attachments, and skips saved instructions', async () => {
    const nodes = [
      node('i', null, 'user', { content_type: 'user_editable_context', user_profile: 'Private' }),
      node('v', 'i', 'user', said({ content_type: 'audio_transcription', text: 'Spoken' }, { content_type: 'audio_asset_pointer' })),
      node('p', 'v', 'tool', { content_type: 'tether_quote', result: 'Page text' }),
      node('f', 'p', 'user', said('Read'), { metadata: { attachments: [{ name: 'a.pdf', mime_type: 'application/pdf' }, { name: 'b.png', mime_type: 'image/png' }] } }),
    ]
    const { text, status } = await ingest([{ ...gpt('a', nodes, { current_node: 'f' }), id: undefined, conversation_id: 'a' }])
    expect(text('a')).toBe('user: Spoken\n[Audio]\ntool: Page text\nuser: Read\n[Attachment: a.pdf]')
    expect(status.skipped.messages).toEqual({ hidden: 1 })
  })
})

describe('text in unusual places', () => {
  it('keeps plain string content, and the first text field that is not blank', async () => {
    const messages = [
      { role: 'user', content: 'Plain string' },
      { role: 'tool', content: { content_type: 'execution_output', text: '', result: 'Result' } },
      { role: 'tool', content: { content_type: 'tether_browsing_display', result: '', summary: 'Summary' } },
      'not an object',
      { role: 'assistant', content: { content_type: 'text', parts: ['Kept', { content_type: 'mystery' }] } },
      { role: 'user', content: { content_type: 'code', text: '' } },
    ]
    const { text, status } = await ingest([{ id: 'a', title: 'Chat a', messages }])
    expect(text('a')).toBe('user: Plain string\ntool: Result\ntool: Summary\nassistant: Kept')
    expect(status.skipped.messages).toEqual({ unsupported_content: 2, empty: 1 })
  })

  it('counts Claude entries and blocks it cannot read', async () => {
    const blocks = [{ type: 'text', text: 'Hi' }, { type: 'mystery' }, { type: 'tool_result' }]
    const files = [{ file_name: 'a.txt', extracted_content: 'One' }, { file_name: 'a.txt', extracted_content: 'Two' }]
    const { text, status } = await ingest([claude('a', [null as any, { sender: 'human', content: blocks, attachments: files }])])
    expect(text('a')).toBe('user: Hi\n[Attachment: a.txt]\nOne\n[Attachment: a.txt]\nTwo')
    expect(status.skipped.messages).toEqual({ unsupported_content: 2, tool_content: 1 })
  })
})

describe('Claude messages', () => {
  it('reads text blocks when the text field is empty', async () => {
    const messages = [
      { uuid: 'm1', sender: 'human', text: '', content: [{ type: 'text', text: 'One' }, { type: 'text', text: 'Two' }] },
      { uuid: 'm2', sender: 'assistant', text: 'Plain' },
    ]
    const { text, conversation } = await ingest([claude('a', messages)])
    expect(text('a')).toBe('user: One\nTwo\nassistant: Plain')
    expect(conversation('a').update_time).toBe(Date.parse('2026-01-03T00:00:00Z') / 1000)
  })

  it('includes attachment text with a label, and names files without text', async () => {
    const messages = [
      {
        uuid: 'm1', sender: 'human', text: 'Review this',
        attachments: [{ file_name: 'notes.txt', extracted_content: 'Buy seeds' }],
        files: [{ file_name: 'garden.png' }],
      },
      { uuid: 'm2', sender: 'human', text: '', attachments: [{ file_name: 'b.txt', extracted_content: 'Only this' }] },
    ]
    const { text } = await ingest([claude('a', messages)])
    expect(text('a')).toBe(
      'user: Review this\n[Attachment: notes.txt]\nBuy seeds\n[Attachment: garden.png]\nuser: [Attachment: b.txt]\nOnly this'
    )
  })

  it('keeps text that only the text field or only a block has', async () => {
    const image = { type: 'image' }
    const messages = [
      { sender: 'human', text: 'Real question', content: [image] },
      { sender: 'assistant', text: 'Intro. Detail.', content: [{ type: 'text', text: 'Detail.' }] },
      { sender: 'human', text: 'One', content: [{ type: 'text', text: 'Two' }] },
      { sender: 'assistant', text: 'A\n\nB', content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] },
    ]
    const { text } = await ingest([claude('a', messages)])
    expect(text('a')).toBe('user: Real question\n[Image]\nassistant: Intro. Detail.\nuser: One\nTwo\nassistant: A\nB')
  })

  it('names each attachment once', async () => {
    const file = { file_name: 'a.pdf' }
    const { text } = await ingest([claude('a', [{ sender: 'human', text: 'See', attachments: [{ ...file, extracted_content: 'Inside' }], files: [file] }])])
    expect(text('a')).toBe('user: See\n[Attachment: a.pdf]\nInside')
  })

  it('reports content it leaves out', async () => {
    const blocks = [{ type: 'thinking', thinking: 'Hmm' }, { type: 'tool_use', name: 'search' }, { type: 'text', text: 'Done' }]
    const { text, status } = await ingest([claude('a', [{ uuid: 'm1', sender: 'assistant', text: 'Done', content: blocks }])])
    expect(text('a')).toBe('assistant: Done')
    expect(status.skipped.messages).toEqual({ reasoning: 1, tool_content: 1 })
  })
})

describe('import status', () => {
  it('counts what was indexed and names what was skipped', async () => {
    const empty = gpt('empty', [node('r', null, 'system', null)], { current_node: 'r' })
    const { status } = await ingest([simple('a'), empty, { id: 'odd', title: 'No messages field' }, 7])
    expect(status).toMatchObject({
      status: 'completed', totalConversations: 4, indexedConversations: 1,
      skipped: { conversations: { no_messages: 1, unrecognized_format: 2 } },
    })
    expect(status.skipped.examples).toContainEqual({ id: 'empty', reason: 'no_messages' })
  })

  it('completes when every conversation is already known', async () => {
    const { db } = await ingest([simple('a')])
    const { status } = await ingest([simple('a')], { db, upload: 'u2' })
    expect(status).toMatchObject({ status: 'completed', indexedConversations: 0 })
  })

  it('reports anything after the end of the JSON', async () => {
    const [a, b] = [JSON.stringify(simple('a')), JSON.stringify(simple('b'))]
    for (const file of [`[${a}}, ${b}]`, `[${a}]\n[${b}]`, `{"x":${a}} {"y":${b}}`]) {
      const { status, text } = await ingest(file)
      expect(text('a')).toBeDefined()
      expect(status).toMatchObject({ status: 'completed', totalConversations: 2, skipped: { conversations: { unreadable_json: 1 } } })
    }
    expect((await ingest(` [${a}] \r\n`)).status.skipped.conversations).toEqual({})
  })

  it('fails at once, with a reason, for a file that is not JSON', async () => {
    const { status, retries } = await ingest('PK\u0003\u0004', { deliveries: 4 })
    expect(retries).toBe(0)
    expect(status).toMatchObject({ status: 'failed', errorMessage: 'This file is not a JSON array or object.' })
  })

  it('fails when nothing in the file is a conversation', async () => {
    for (const file of ['{}', '[]', '', '[{"a":1}]']) {
      const { status, retries } = await ingest(file)
      expect(status.status).toBe('failed')
      expect(status.errorMessage).toContain('No conversations')
      expect(retries).toBe(0)
    }
  })

  it('reports a file that ends early', async () => {
    const whole = JSON.stringify([simple('a'), simple('b')])
    for (const cut of [whole.slice(0, -30), whole.slice(0, -1)]) {
      const { status, text } = await ingest(cut)
      expect(text('a')).toBeDefined()
      expect(status.skipped.conversations.unreadable_json).toBe(1)
    }
    const line = JSON.stringify(simple('a'))
    const ndjson = await ingest(`${line}\n${line.slice(0, 40)}`, { name: 'export.ndjson' })
    expect(ndjson.status.skipped.conversations.unreadable_json).toBe(1)
  })

  it('reads an object whose keys contain colons and quotes', async () => {
    const { text } = await ingest({ 'Plan: "garden"': simple('a'), 'x:y': simple('b') })
    expect(text('a')).toBeDefined()
    expect(text('b')).toBeDefined()
  })
})

describe('notebook chat_export sources', () => {
  it('lists what was left out in the job, and stores only the kept branch', async () => {
    const chat = gpt(
      'a',
      [node('q', null, 'user', said('Question')), node('new', 'q', 'assistant', said('Kept')), node('old', 'q', 'assistant', said('Dropped'))],
      { current_node: 'new' }
    )
    const { writes, writeParams } = await ingest([chat, { id: 'odd' }], {
      rows: [{ id: 's1', title: 'Source', content_hash: '', status: 'pending' }],
      job: {
        job_id: 'u1', workspace_id: 'w', notebook_id: 'n', source_id: 's1',
        r2_key: 'uploads/x', parser_type: 'chat_export', content_hash: 'h',
      },
    })
    expect(writeParams.find((params) => params[0] === 'completed')?.[1]).toBe(
      'Conversations left out: unrecognized_format 1. Message content left out: other_branch 1.'
    )
    const chunk = writeParams[writes.findIndex((sql) => sql.includes('INTO chunks'))]
    expect(chunk).toContain('Title: Chat a\n\nuser: Question\nassistant: Kept')
  })
})

describe('import failures', () => {
  it('stays "processing" while a retry is coming, and is "failed" only after the last one', async () => {
    const { max_retries } = /max_retries = (?<max_retries>\d+)/.exec(wranglerToml)!.groups!
    const deliveries = Number(max_retries) + 1
    const once = await ingest([simple('a')], { failUpserts: [1], deliveries })
    expect(once.statuses.map((s) => s.status)).toEqual(['processing', 'completed'])
    expect(once.statuses[0].errorMessage).toContain('VECTOR_UPSERT_ERROR')
    expect(once.status.errorMessage).toBeUndefined()
    // The conversation was stored by this upload, so it is not "already imported".
    expect(once.status).toMatchObject({ indexedConversations: 1, skipped: { conversations: {} } })
    const never = await ingest([simple('a')], { failUpserts: [1, 2, 3, 4], deliveries })
    expect(never.statuses.map((s) => s.status)).toEqual(['processing', 'processing', 'processing', 'failed'])
  })

  it('marks a notebook job as failed when it will not be retried', async () => {
    const job = { job_id: 'u1', workspace_id: 'w', notebook_id: 'n', source_id: 's1', r2_key: 'uploads/u1', parser_type: 'chat_export', content_hash: 'h' }
    const rows = [{ id: 's1', title: 'Source', content_hash: '', status: 'pending' }]
    const failed = (params: unknown[][]) => params.filter((p) => p[0] === 'failed').map((p) => p.at(-1))
    expect(failed((await ingest('[]', { rows, job, deliveries: 3 })).writeParams)).toEqual([])
    expect(failed((await ingest('[]', { rows, job, deliveries: 4 })).writeParams)).toEqual(['u1', 's1'])
  })

  it.each(['conversations.json', 'export.ndjson'])('retries %s when a batch cannot be stored, instead of calling it a parse error', async (name) => {
    const items = many(250)
    const file = name.endsWith('ndjson') ? items.map((c) => JSON.stringify(c)).join('\n') : items
    const { retries, status, conversationVectors } = await ingest(file, { name, failUpserts: [2], deliveries: 2 })
    expect(retries).toBe(1)
    expect(status).toMatchObject({ status: 'completed', indexedConversations: 250 })
    expect(status.skipped.conversations).toEqual({})
    expect(conversationVectors.size).toBe(250)
  })

  it('does not skip a batch on resume because earlier lines were unreadable', async () => {
    const lines = many(300).flatMap((c, i) => (i < 100 ? ['{broken', JSON.stringify(c)] : [JSON.stringify(c)]))
    const { status, conversationVectors } = await ingest(lines.join('\n'), { name: 'export.ndjson', failUpserts: [3], deliveries: 2 })
    expect(conversationVectors.size).toBe(300)
    expect(status.indexedConversations).toBe(300)
    expect(status.skipped.conversations).toEqual({ unreadable_json: 100 })
  })
})
