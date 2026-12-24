import { chunkMessages } from './chunk'
import { documentInput, embedDocuments } from './conversation-embeddings'
import { ConversationStore, conversationKey, vectorId, type ChunkMetadata, type PreparedConversation, type Upload } from './conversation-store'
import { extractConversation, type ExtractedConversation, type ExtractedMessage } from './extract'
import { sha256Hex } from './hash'
import type { ImportReport } from './import-report'
import type { Env } from './types'

/**
 * Part of every content hash. Raise it when extraction or chunking changes, so
 * that the next import of an unchanged conversation indexes it again.
 */
const INDEX_VERSION = 2

/** Vectorize accepts 1,000 vectors per upsert. It states no limit for deletes. */
const VECTORS_PER_UPSERT = 500
const VECTORS_PER_DELETE = 100

/** Store a batch of exported items. */
export async function importItems(items: unknown[], upload: Upload, env: Env, report: ImportReport): Promise<void> {
  const conversations: ExtractedConversation[] = []
  for (const item of items) {
    const extracted = extractConversation(item)
    if (extracted) conversations.push(extracted)
    else report.skipConversation(readId(item), 'unrecognized_format')
  }
  await importConversations(conversations, upload, env, report)
}

/**
 * Store conversations. For unchanged ones, write only that this upload has them too.
 *
 * Safe to repeat after a crash at any point: a conversation is `ready` only when
 * its rows and vectors are complete, and vector IDs are the same every time.
 */
export async function importConversations(
  conversations: ExtractedConversation[],
  upload: Upload,
  env: Env,
  report: ImportReport
): Promise<void> {
  if (!env.DB) throw new Error('The D1 binding DB is required to import conversations')
  const store = new ConversationStore(env.DB)

  const incoming = new Map<string, PreparedConversation>()
  for (const extracted of conversations) {
    report.skipMessages(extracted.skipped)
    if (extracted.messages.length === 0) {
      report.skipConversation(extracted.id, 'no_messages')
      continue
    }
    const conversation = await prepare(extracted)
    const earlier = incoming.get(conversation.key)
    if (earlier) report.skipConversation(conversation.id, 'duplicate')
    if (!earlier || earlier.update_time <= conversation.update_time) incoming.set(conversation.key, conversation)
  }

  const stored = await store.find([...incoming.keys()])
  const changed: PreparedConversation[] = []
  const unfinished: PreparedConversation[] = []
  const same: PreparedConversation[] = []
  for (const conversation of incoming.values()) {
    const known = stored.get(conversation.key)
    if (!known) changed.push(conversation)
    else if (known.deleted) report.skipConversation(null, 'deleted') // Its ID is not kept
    else if (known.content_hash === conversation.content_hash) {
      const isLater = known.uploaded_at < upload.uploaded_at && known.upload_id !== upload.id
      if (isLater || known.update_time < conversation.update_time) same.push(conversation)
      if (!known.ready) unfinished.push(conversation)
      else if (known.upload_id === upload.id) report.indexed() // Stored before this upload was retried
      else report.skipConversation(conversation.id, 'unchanged')
    } else if (
      known.update_time > conversation.update_time ||
      (known.update_time === conversation.update_time && known.uploaded_at > upload.uploaded_at)
    ) {
      report.skipConversation(conversation.id, 'older_version')
    } else changed.push(conversation)
  }

  await store.replace(changed, upload)
  const written = [...changed, ...unfinished]
  if (written.length > 0) await syncVectors(written, store, env)
  // Last, because a retry counts what this upload owns as stored by it.
  const gone = await store.touch(same, upload)
  if (gone.length > 0) {
    await store.replace(gone, upload)
    await syncVectors(gone, store, env)
  }
  written.forEach(() => report.indexed())
}

async function syncVectors(conversations: PreparedConversation[], store: ConversationStore, env: Env): Promise<void> {
  const byKey = new Map(conversations.map((c) => [c.key, c]))
  const keys = [...byKey.keys()]

  const missing = await store.chunksToEmbed(keys)
  for (let i = 0; i < missing.length; i += VECTORS_PER_UPSERT) {
    const refs = missing.slice(i, i + VECTORS_PER_UPSERT)
    const inputs = refs.map(({ conversation_key, n }) => {
      const conversation = byKey.get(conversation_key)!
      return documentInput(conversation.title, conversation.chunks[n].text)
    })
    const vectors = await embedDocuments(inputs, env)
    await env.CONVERSATION_INDEX.upsert(
      refs.map((ref, j) => ({
        id: vectorId(ref),
        values: vectors[j],
        metadata: byKey.get(ref.conversation_key)!.chunks[ref.n].metadata,
      }))
    )
  }

  const stale = (await store.staleVectors(keys)).map(vectorId)
  for (let i = 0; i < stale.length; i += VECTORS_PER_DELETE) {
    await env.CONVERSATION_INDEX.deleteByIds(stale.slice(i, i + VECTORS_PER_DELETE))
  }
  await store.markReady(keys)
}

async function prepare(conversation: ExtractedConversation): Promise<PreparedConversation> {
  const { title } = conversation
  // SQLite's text functions stop at a NUL character. Chunks are made again from the
  // stored text later, so they have to be made without it here too.
  const messages = conversation.messages.map((m) => ({ ...m, text: m.text.replaceAll('\0', '') }))
  const content = [title, messages.map((m) => [m.id, m.role, m.text, m.create_time])]
  const content_hash = await sha256Hex(JSON.stringify([INDEX_VERSION, ...content, conversation.source, conversation.create_time]))
  // Without an ID, the same content still has to map to the same conversation, also in a later version.
  const id = conversation.id ?? `content-${(await sha256Hex(JSON.stringify(content))).slice(0, 32)}`
  const chunks = await Promise.all(
    chunkMessages(messages).map(async (chunk) => {
      const isDated = (m: ExtractedMessage) => m.create_time !== null
      const dated = messages.slice(chunk.first_position, chunk.last_position + 1).find(isDated) ?? messages.slice(0, chunk.first_position).reverse().find(isDated)
      const create_time = dated?.create_time ?? conversation.create_time
      const metadata: ChunkMetadata = { source: conversation.source, ...(create_time === null ? {} : { create_time }) }
      // With the metadata, because Vectorize can change that only together with the vector.
      return { ...chunk, metadata, text_hash: await sha256Hex(JSON.stringify([documentInput(title, chunk.text), metadata])) }
    })
  )
  return { ...conversation, messages, id, key: await conversationKey(id), content_hash, chunks }
}

function readId(item: unknown): string | null {
  const { id, uuid } = (item ?? {}) as { id?: unknown; uuid?: unknown }
  return [id, uuid].find((value): value is string => typeof value === 'string') ?? null
}
