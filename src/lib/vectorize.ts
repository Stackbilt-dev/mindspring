import type {
  Env,
  ConversationMetadata,
  ConversationRecord,
  ConversationSummaryRecord,
  SearchResult,
} from './types'
import { SearchFailedError } from './search-error'

/**
 * Cloudflare Vectorize client — wraps the VECTORIZE binding.
 *
 * Vectorize has a 10KB metadata limit per vector. Conversation text
 * can be much larger, so we split storage:
 *   - Vectorize: vector + metadata (id, title, text_preview, timestamps)
 *   - KV: full conversation record under conv:{id}
 *
 * This keeps vector queries fast while preserving full text for display.
 */

const TEXT_PREVIEW_LENGTH = 500

/**
 * Most matches Vectorize returns when metadata is included.
 * https://developers.cloudflare.com/vectorize/platform/limits/
 */
export const MAX_SEARCH_LIMIT = 50

/** A filter must stay under 2048 bytes of JSON; 50 notebook UUIDs take 1976. */
const NOTEBOOKS_PER_FILTER = 50

type NotebookSearchResult = SearchResult & { notebook_id?: string; source_id?: string }

function clampLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_SEARCH_LIMIT)
}

function metadataOf(match: VectorizeMatch): ConversationMetadata | undefined {
  return match.metadata as unknown as ConversationMetadata | undefined
}

export class VectorStore {
  private vectorize: VectorizeIndex
  private kv: KVNamespace

  constructor(env: Env) {
    this.vectorize = env.VECTORIZE
    this.kv = env.KV
  }

  /**
   * Upsert conversations: store vectors in Vectorize, full text in KV.
   */
  async upsert(
    items: Array<{
      id: string
      vector: number[]
      record: ConversationRecord
    }>
  ): Promise<void> {
    if (items.length === 0) return

    // Store full records in KV
    await Promise.all(
      items.map((item) =>
        this.kv.put(`conv:${item.id}`, JSON.stringify(item.record))
      )
    )
    await Promise.all(
      items.map((item) =>
        this.kv.put(
          `convmeta:${item.id}`,
          JSON.stringify({
            id: item.record.id,
            title: item.record.title,
            text_preview: item.record.text.slice(0, TEXT_PREVIEW_LENGTH),
            create_time: item.record.create_time,
            source: item.record.source,
          } satisfies ConversationSummaryRecord)
        )
      )
    )

    // Upsert vectors with metadata to Vectorize
    const vectors: VectorizeVector[] = items.map((item) => ({
      id: item.id,
      values: item.vector,
      metadata: {
        id: item.record.id,
        title: item.record.title,
        text_preview: item.record.text.slice(0, TEXT_PREVIEW_LENGTH),
        create_time: item.record.create_time,
        update_time: item.record.update_time,
        source: item.record.source,
        upload_id: item.record.upload_id,
        ...(item.record.notebook_id
          ? { notebook_id: item.record.notebook_id }
          : {}),
        ...(item.record.source_id ? { source_id: item.record.source_id } : {}),
        ...(item.record.chunk_id ? { chunk_id: item.record.chunk_id } : {}),
        ...(item.record.content_hash
          ? { content_hash: item.record.content_hash }
          : {}),
      } satisfies ConversationMetadata,
    }))

    await this.vectorize.upsert(vectors)
  }

  /**
   * Semantic search across conversations, leaving out notebook chunks.
   *
   * Notebook chunks share the index and are dropped after the query: filtering
   * inside Vectorize would hide every conversation stored before the filter's
   * metadata index existed. `incomplete` is true when the dropped chunks took
   * places that further matching conversations could have had.
   */
  async searchConversations(
    queryVector: number[],
    limit: number,
    scoreThreshold: number,
    options: { hydrateFullText?: boolean } = {}
  ): Promise<{ results: SearchResult[]; incomplete: boolean }> {
    const wanted = clampLimit(limit)
    const matches = await this.query(queryVector, MAX_SEARCH_LIMIT)
    const found = matches
      .filter((m) => !metadataOf(m)?.notebook_id && m.score >= scoreThreshold)
      .slice(0, wanted)
    const lowestScore = matches[matches.length - 1]?.score ?? 0
    const incomplete =
      found.length < wanted &&
      matches.length === MAX_SEARCH_LIMIT &&
      lowestScore >= scoreThreshold

    return { results: await this.toResults(found, options.hydrateFullText ?? true), incomplete }
  }

  /**
   * Semantic search inside the given notebooks. Vectorize applies the filter, and
   * each hit is checked again so that no other notebook's content can get out.
   *
   * Needs a metadata index on `notebook_id`. Vectors written before that index
   * existed never match, so `matched` (hits at any score) lets callers tell
   * "not searchable yet" from "scored too low".
   */
  async searchNotebooks(
    queryVector: number[],
    notebookIds: string[],
    limit: number,
    scoreThreshold: number
  ): Promise<{ results: NotebookSearchResult[]; matched: number }> {
    const topK = clampLimit(limit)
    const allowed = new Set(notebookIds)
    const batches: string[][] = []
    for (let i = 0; i < notebookIds.length; i += NOTEBOOKS_PER_FILTER) {
      batches.push(notebookIds.slice(i, i + NOTEBOOKS_PER_FILTER))
    }

    const matches = (
      await Promise.all(
        batches.map((ids) => this.query(queryVector, topK, { notebook_id: { $in: ids } }))
      )
    )
      .flat()
      .filter((m) => allowed.has(metadataOf(m)?.notebook_id ?? ''))
    const found = matches
      .filter((m) => m.score >= scoreThreshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)

    return { results: await this.toResults(found, true), matched: matches.length }
  }

  /**
   * Write existing vectors again, unchanged, so that metadata indexes created
   * since then cover them. Returns the IDs Vectorize does not have.
   */
  async rewrite(ids: string[]): Promise<{ rewritten: number; missing: string[] }> {
    if (ids.length === 0) return { rewritten: 0, missing: [] }
    let vectors: VectorizeVector[]
    try {
      vectors = await this.vectorize.getByIds(ids)
      if (vectors.length > 0) await this.vectorize.upsert(vectors)
    } catch (err) {
      throw new SearchFailedError(err, 'Vectorize failed. Send the same cursor again. The Worker logs have the details.')
    }
    const found = new Set(vectors.map((v) => v.id))
    return { rewritten: vectors.length, missing: ids.filter((id) => !found.has(id)) }
  }

  private async query(
    queryVector: number[],
    topK: number,
    filter?: VectorizeVectorMetadataFilter
  ): Promise<VectorizeMatch[]> {
    try {
      const { matches } = await this.vectorize.query(queryVector, {
        topK,
        returnMetadata: 'all',
        ...(filter ? { filter } : {}),
      })
      return matches
    } catch (err) {
      throw new SearchFailedError(err)
    }
  }

  private toResults(
    matches: VectorizeMatch[],
    hydrateFullText: boolean
  ): Promise<NotebookSearchResult[]> {
    return Promise.all(
      matches.map(async (match) => {
        const meta = metadataOf(match)
        const id = meta?.id ?? match.id
        const full = hydrateFullText ? await this.getById(id) : null
        return {
          id,
          title: full?.title ?? meta?.title ?? 'Untitled',
          text: full?.text ?? meta?.text_preview ?? '',
          create_time: full?.create_time ?? meta?.create_time ?? 0,
          score: match.score,
          ...(meta?.notebook_id ? { notebook_id: meta.notebook_id } : {}),
          ...(meta?.source_id ? { source_id: meta.source_id } : {}),
        }
      })
    )
  }

  /**
   * Get a single conversation by ID from KV.
   */
  async getById(id: string): Promise<ConversationRecord | null> {
    const raw = await this.kv.get(`conv:${id}`)
    return raw ? JSON.parse(raw) : null
  }

  /**
   * List conversations from KV (paginated via cursor). Notebook chunks share
   * the prefix and are left out, so a page can hold fewer than `limit` items.
   */
  async list(
    limit: number = 20,
    cursor?: string
  ): Promise<{
    conversations: ConversationSummaryRecord[]
    cursor: string | null
  }> {
    let list = await this.kv.list({
      prefix: 'convmeta:',
      limit,
      cursor,
    })

    // Backward compatibility: older deployments only have conv:* keys.
    if (!cursor && list.keys.length === 0) {
      list = await this.kv.list({
        prefix: 'conv:',
        limit,
      })
    }

    const conversations = await Promise.all(
      list.keys.map(async (key) => {
        const raw = await this.kv.get(key.name)
        if (!raw) return null

        if (key.name.startsWith('convmeta:')) {
          return JSON.parse(raw) as ConversationSummaryRecord
        }

        const record = JSON.parse(raw) as ConversationRecord
        return {
          id: record.id,
          title: record.title,
          text_preview: record.text.slice(0, TEXT_PREVIEW_LENGTH),
          create_time: record.create_time,
          source: record.source,
        } satisfies ConversationSummaryRecord
      })
    )

    return {
      conversations: conversations.filter(
        (value): value is ConversationSummaryRecord =>
          value !== null && value.source !== 'doc'
      ),
      cursor: list.list_complete ? null : list.cursor,
    }
  }

  /**
   * Get index info (Vectorize doesn't expose detailed stats,
   * so we return what's available).
   */
  async getStats(): Promise<{
    description: VectorizeIndexDetails
  }> {
    const info = await this.vectorize.describe()
    return { description: info }
  }
}
