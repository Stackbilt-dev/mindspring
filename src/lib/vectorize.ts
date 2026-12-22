import type {
  Env,
  ConversationMetadata,
  ConversationRecord,
  SearchResult,
} from './types'
import { SearchFailedError } from './search-error'

/**
 * Notebook chunks: vectors in the VECTORIZE index, text in KV. Conversations are
 * in D1 and CONVERSATION_INDEX (conversation-search.ts).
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
   * Upsert chunks: store vectors in Vectorize, full text in KV.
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

    return { results: await this.toResults(found), matched: matches.length }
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
    matches: VectorizeMatch[]
  ): Promise<NotebookSearchResult[]> {
    return Promise.all(
      matches.map(async (match) => {
        const meta = metadataOf(match)
        const id = meta?.id ?? match.id
        const full = await this.getById(id)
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
   * Get a single chunk by ID from KV.
   */
  async getById(id: string): Promise<ConversationRecord | null> {
    const raw = await this.kv.get(`conv:${id}`)
    return raw ? JSON.parse(raw) : null
  }


}
