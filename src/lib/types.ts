import type { MessageSkipReason } from './message-content'
import type { ParsePosition } from './stream-parser'

// API key types — defined here to avoid circular imports between auth.ts and types.ts
export interface ApiKeyRecord {
  name: string
  scope: ApiKeyScope
  createdAt: string
  lastUsedAt: string | null
  revoked: boolean
}

export type ApiKeyScope = 'admin' | 'ingest' | 'memory' | 'read'

// Hono context variables set by middleware
export interface AppVariables {
  requestId: string
  authKey: string
  authRecord: ApiKeyRecord
}

// Cloudflare bindings
export interface Env {
  UPLOADS_BUCKET: R2Bucket
  INGESTION_QUEUE: Queue<IngestionMessage>
  KV: KVNamespace
  AI: Ai
  /** Notebook chunks, and conversation vectors from before v0.5. */
  VECTORIZE: VectorizeIndex
  /** One vector per conversation chunk. */
  CONVERSATION_INDEX: Vectorize
  ASSETS: Fetcher
  /** Calls a minute for each key to /api/memories. */
  MEMORY_READS: RateLimit
  MEMORY_WRITES: RateLimit
  DB?: D1Database

  // Vars
  CHAT_MODEL?: string
  /** Secret. An admin key that works from the first deploy on. */
  ADMIN_KEY?: string
}

// Queue message for ingestion jobs
export interface IngestionMessage {
  uploadId?: string
  r2Key?: string
  job_id?: string
  workspace_id?: string
  notebook_id?: string
  source_id?: string
  r2_key?: string
  parser_type?: 'markdown' | 'txt' | 'pdf' | 'url' | 'chat_export'
  content_hash?: string
  userId?: string
  /** Where an import that needs more than one run continues. */
  resume?: ImportCheckpoint
  /** Continue importing the stored uploads again. */
  reindex?: { run: string; step: number }
  /** Continue deleting. What is left to do is in D1. */
  deletion?: true
  /** Only the newest retry of a deletion is still wanted. Without this, the message always counts. */
  retry?: string
}

// Upload progress stored in KV
export interface UploadProgress {
  status: 'uploading' | 'processing' | 'completed' | 'failed'
  r2Key: string
  fileName: string
  fileSize: number
  totalConversations: number | null
  processedConversations: number
  lastCheckpointIndex: number
  indexedConversations?: number
  skipped?: ImportSkipped
  errorMessage?: string
  createdAt: string
  updatedAt: string
}

export type ConversationSkipReason =
  | 'unchanged'
  | 'older_version'
  | 'duplicate'
  | 'no_messages'
  | 'unrecognized_format'
  | 'unreadable_json'
  /** The user deleted this conversation by itself, and it stays deleted. */
  | 'deleted'

export interface ImportCheckpoint {
  position: ParsePosition
  indexed: number
  skipped: ImportSkipped
}

// What an import left out, as counts by reason
export interface ImportSkipped {
  conversations: Partial<Record<ConversationSkipReason, number>>
  messages: Partial<Record<MessageSkipReason, number>>
  /** The first 50 skipped conversations. */
  examples: Array<{ id: string | null; reason: ConversationSkipReason }>
}

// Vectorize metadata stored alongside each vector.
// Vectorize has a 10KB metadata limit per vector, so full conversation
// text is stored in KV (conv:{id}) and only a preview goes here.
export interface ConversationMetadata {
  id: string
  title: string
  text_preview: string  // First 500 chars for display
  create_time: number
  update_time: number
  source: 'gpt' | 'claude' | 'doc'
  upload_id: string
  notebook_id?: string
  source_id?: string
  chunk_id?: string
  content_hash?: string
}

/** KV keys of conversations from before v0.5, and of notebook chunks. */
export const OLD_RECORD_PREFIX = 'conv:'

// Full conversation record stored in KV
export interface ConversationRecord {
  id: string
  title: string
  text: string
  create_time: number
  update_time: number
  source: 'gpt' | 'claude' | 'doc'
  upload_id: string
  notebook_id?: string
  source_id?: string
  chunk_id?: string
  content_hash?: string
}

/** A stored conversation in a list. `text` is a preview. */
export interface ConversationSummary {
  id: string
  title: string
  text: string
  create_time: number
  source: 'gpt' | 'claude'
}

export interface ConversationMessage {
  position: number
  id: string
  role: string
  text: string
  create_time: number | null
}

export interface ConversationDetail extends Omit<ConversationSummary, 'text'> {
  update_time: number
  upload_id: string
  messages: ConversationMessage[]
}

/** One conversation found by search, and the message where the match is. */
export interface ConversationHit extends ConversationSummary {
  key: string
  position: number
  /** Similarity in meaning, or null when only keywords matched. */
  score: number | null
}

export type ConversationResult = Omit<ConversationHit, 'key'> & { url: string }

// Notebook search result returned to clients
export interface SearchResult {
  id: string
  title: string
  text: string
  create_time: number
  score: number
}
