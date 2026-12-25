# MindSpring Architecture

## Runtime Model

- Cloudflare Worker (Hono) serves API + static SPA
- Queue consumer handles asynchronous ingestion
- Data planes:
  - Vectorize: embeddings + lightweight metadata
  - KV: API keys, rate limits, request telemetry, upload progress, notebook chunk text, and conversations from before v0.5
  - D1: conversations, messages and their full-text index; v2 notebook/source/chunk/job state
  - R2: raw uploaded source files

## v1 vs v2 Boundaries

### v1 (`/api/*`)

- Primary primitive: conversation archive
- Storage pattern:
  - conversations and messages in D1; notebook chunk text in KV (`conv:*`)
  - vector metadata in Vectorize
- Ingestion supports JSON array/object conversation exports

### v2 (`/api/v2/workspaces/:workspaceId/notebooks/*`)

- Primary primitive: Knowledge Notebook (workspace scoped)
- Storage pattern:
  - notebooks/sources/chunks/jobs in D1
  - vectors in Vectorize with notebook/source/chunk metadata pointers
  - raw files in R2
- Ingestion supports parser-typed jobs from source registration
- Current parser coverage: `markdown`, `txt`, `chat_export` (+ NDJSON thread-compatible ingest path)
- Artifacts are persisted in D1 with `snapshot_hashes`; stale state is computed by comparing current source hashes.

## Conversation search

1. the query is embedded, and matched against `CONVERSATION_INDEX` (up to 100 chunks) and the D1 full-text index (any word, and the exact phrase from three words)
2. a message is a keyword match only if it has a third of the query, with rare words weighing more
3. each list keeps the best place per conversation; vector matches are dropped when the chunk is gone from D1 or its new text has no vector yet
4. the lists are merged by reciprocal rank fusion; a phrase found in at most 10 conversations goes first
5. results point to a message; chat reads the matching passage from D1

## Notebook query flow

1. request enters notebook scoped route
2. embedding generated via Workers AI
3. vector search in Vectorize
4. notebook scope enforced via a metadata filter in Vectorize, then a check of each hit
5. a failed search returns 502, and a failed model returns the citations with an `error`; neither falls back to unrelated chunks

## Deletion Model

- Conversations and uploads are deleted for good: hidden in one D1 transaction, then removed from every store by the queue consumer. The uploaded file goes only with its upload, not with one conversation. See `docs/design/deletion.md`
- Deleting a notebook only hides it and its sources (`deleted_at` in D1)

## Design Constraints

- Module size cap: < 400 lines per source module
- Keep runtime dependency surface minimal (Hono only)
- Prefer deterministic, source-grounded outputs with explicit citations
- Keep OSS-safe boundaries: no secrets/PII artifacts in tracked files
