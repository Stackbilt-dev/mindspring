<div align="center">
<img src="assets/banner.png" alt="MindSpring — semantic conversation search" width="100%" />
</div>

# MindSpring

Cloudflare-native source intelligence backend for Knowledge Notebooks.

MindSpring started as semantic search over ChatGPT/Claude exports and now runs in a hybrid mode:

- `v1`: conversation archive ingestion/search/chat
- `v2`: workspace-scoped Knowledge Notebooks with sources, ingestion jobs, scoped retrieval, chat, and persisted artifacts

## Current State

MindSpring is currently in a hybrid state:

- `v1` routes (`/api/*`) are production-ready for conversation export ingestion/search/chat.
- `v2` routes (`/api/v2/workspaces/:workspaceId/notebooks/*`) are live for notebook scaffolding and backend ingestion flow:
  - create notebook
  - list/get/update/soft-delete notebook
  - register source upload
  - list/get notebook sources
  - job status polling
  - notebook-scoped search
  - notebook-scoped chat with citations
  - chunk diagnostics (`GET .../chunks`)
  - artifact create/list/detail with source-hash snapshots and stale detection
- `v2` parser support currently includes:
  - `markdown`
  - `txt`
  - `chat_export`
- NDJSON thread ingestion is supported on the simple upload path and is compatible with scheduled write pipelines like AEGIS `conversation-facts`.

## OSS Hygiene Policy

This repository is public OSS. Keep it free of personal/local-agent artifacts.

Never commit:

- hand-written agent instructions (`CLAUDE.local.md`, `GEMINI.md`, `.cursorrules`, `copilot-instructions.md`). The root `CLAUDE.md` and `AGENTS.md` are allowed only as Charter output compiled from `.ai/`
- migration backup files (`*.pre-adf-migrate.bak`)
- local telemetry artifacts (`.charter/telemetry/*`)
- local secrets (`.env`, `.dev.vars`)

## Architecture

```
Browser (SPA) → Hono API (Cloudflare Worker)
                    ├── Vectorize (vector storage + search)
                    ├── R2 (raw file storage)
                    ├── Workers AI (embeddings + text generation)
                    ├── Queue (async ingestion pipeline)
                    ├── D1 (conversations, messages, full-text index, notebooks)
                    └── KV (state, auth, notebook text, telemetry)
```

**Key design constraints:**

- Single Worker deployment — API + static frontend served together
- Fully Cloudflare-native — no external services (Vectorize, not Qdrant)
- Every module under 400 lines — strict decomposition
- Streaming JSON parser for files up to 1GB+ without memory bloat
- Zero external runtime dependencies beyond Hono

## Frontend

MindSpring includes a vanilla HTML/CSS/JS single-page application served as static assets from the Worker. No build step, no framework dependencies.

**Pages:**

- **Search** — Search by meaning and by keyword with debounced input, score bars, staggered card animations
- **Chat** — RAG-powered conversational interface for asking questions about your conversation history. Uses a Workers AI model to synthesize insights across multiple conversations, with source citations
- **Upload** — Drag-and-drop file upload with multipart chunking for large files (50MB chunks) and real-time progress
- **Detail** — Full conversation view with message threading and similar conversation discovery
- **Settings** — API key configuration and system health dashboard

**Design system:** "Infrastructure Noir" aesthetic using the Cloud Architecture palette — Midnight Console, Architectural Tan, Visionary Purple, System Green, Cloudflare Cyan. Typography: Syne (display), DM Sans (body), JetBrains Mono (data).

## Quick Start

You need:

- [Node.js](https://nodejs.org/) 22.19 or later, and Git
- A [Cloudflare account](https://dash.cloudflare.com/sign-up) with [R2 turned on](https://dash.cloudflare.com/?to=/:account/r2) and the [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/). The free plan has not been tested.

```bash
git clone https://github.com/Stackbilt-dev/mindspring.git
cd mindspring
npm install
npx wrangler login
npm run setup
```

`npm run setup` creates what MindSpring needs in your account, sets up the database and deploys. It prints an **admin key** once: store it in a password manager. Nobody can use your deployment without a key, also not right after it was deployed.

Then open the address that Wrangler printed (`https://mindspring.<your-subdomain>.workers.dev`), go to **Settings**, enter the admin key, and upload your export.

If setup stops, it says which command failed. Fix that and run it again: it continues with what is missing. If you have more than one Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID` to the one to use.

### Updating

```bash
git pull
npm install
npm run setup
```

This applies new database migrations before it deploys. Your data and your admin key stay.

If `git pull` stops because you changed `wrangler.toml`, for example to add your IDs, keep a copy and take the new file:

```bash
cp wrangler.toml my-wrangler.toml
git checkout wrangler.toml
git pull
```

You do not need the IDs any more. Copy your other changes to the new file, such as another `CHAT_MODEL`. If your copy has another `name` for the Worker, put that name in the new file before you run setup: otherwise setup makes a second, empty installation. Setup stops, and changes nothing, if the storage in `wrangler.toml` is not what your Worker uses.

If you come from a version before v0.5, also read [Upgrading conversations](#upgrading-conversations-to-v05) and [Upgrading notebooks](#upgrading-notebooks-to-v05). Skip the first step of both: setup has done it.

You can also deploy with `npx wrangler deploy`, but then create new indexes and apply migrations yourself first. It does not check the names in `wrangler.toml` as setup does.

## API Reference

All endpoints require an API key via `Authorization: Bearer <key>` or `X-API-Key: <key>`.

### v2 Knowledge Notebooks

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks` | `ingest` | Create notebook |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks` | `read` | List notebooks |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId` | `read` | Get notebook |
| `PATCH` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId` | `ingest` | Update notebook metadata/instructions |
| `DELETE` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId` | `admin` | Soft-delete notebook |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/sources` | `ingest` | Register source from uploaded file |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/sources` | `read` | List notebook sources |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/sources/:sourceId` | `read` | Get source detail |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/jobs/:jobId` | `read` | Poll ingestion job status |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/search` | `read` | Notebook-scoped semantic search |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/chat` | `read` | Notebook-scoped chat with citations |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/chunks` | `read` | Chunk diagnostics |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/artifacts` | `ingest` | Create artifact (`briefing_doc`, `faq_glossary`, `implementation_plan`, `world_bible`) |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/artifacts` | `read` | List artifacts |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/artifacts/:artifactId` | `read` | Get artifact detail (includes `stale`) |

### Search & Chat

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `GET` | `/api/search?q=<query>` | `read` | Search conversations by meaning and by keyword. Params: `q` (required), `limit` (max 50), `threshold` (0-1, for matches by meaning only). Each result has the `position` of the message and a `url` that opens it; `score` is null when only keywords matched. Keyword search covers messages, not titles. It needs about a third of the query in one message, where rare and misspelled words count more than common ones, and uses the first 64 different words of a query, without the most common ones when there are very many matches to go through. `incomplete: true` means a few long conversations filled the 100 closest matches, so others may be missing. Returns 502 with `error` and `code` when search cannot run. |
| `POST` | `/api/chat` | `read` | RAG chat. Body: `{"question": "...", "history": [...]}`. Returns `{"answer": "...", "sources": [...], "incomplete": false}`. Returns 502 with `error` and `code` if the search or the chat model fails; `sources` is included when the search had worked. |
| `GET` | `/api/conversations` | `read` | Browse all conversations, newest first. Params: `limit` (max 100), `cursor`. `next_cursor` is null on the last page. |
| `GET` | `/api/conversations/:id` | `read` | Fetch a single conversation by ID, with its `messages`. |
| `GET` | `/api/conversations/:id/similar` | `read` | Find similar conversations. Params: `limit` (max 20). A conversation of about 100 exchanges or more can find only itself; the result is then short, with `incomplete: true`. |

### Upload & Ingestion

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/uploads/simple` | `ingest` | Direct upload for files under 5MB. Send file as body with `X-File-Name` header. |
| `POST` | `/api/uploads` | `ingest` | Initiate multipart upload for large files. Body: `{"fileName": "...", "fileSize": N}`. |
| `POST` | `/api/uploads/:id/part` | `ingest` | Upload a part. Query: `partNumber`, `multipartUploadId`. |
| `POST` | `/api/uploads/:id/complete` | `ingest` | Finalize upload and start ingestion. Body: `{"multipartUploadId": "...", "parts": [...]}`. |
| `GET` | `/api/uploads/:id/status` | `ingest` | Poll ingestion progress. |
| `DELETE` | `/api/uploads/:id` | `admin` | Delete the file and the conversations last imported from it. See "Deleting". |

### Admin

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/auth/keys` | `admin` | Create a new API key. Body: `{"name": "...", "scope": "read\|ingest\|admin"}`. |
| `GET` | `/api/auth/keys` | `admin` | List all API keys (metadata only). |
| `DELETE` | `/api/auth/keys/:name` | `admin` | Revoke every API key with this name. KV can take a minute or more to apply this everywhere. |
| `GET` | `/api/telemetry` | `admin` | Query flow log events. Params: `limit` (max 200), `category`, `cursor`. |
| `GET` | `/api/telemetry/:id` | `admin` | Get all events for a specific request or upload ID. |
| `POST` | `/api/admin/notebook-vectors/rewrite` | `admin` | Make older notebook chunks searchable. See below. |
| `POST` | `/api/admin/reindex` | `admin` | Import every stored upload again, or continue doing so. See below. |
| `GET` | `/api/admin/reindex` | `admin` | Progress, and the files that failed or were imported in part. |
| `POST` | `/api/admin/reindex/cleanup` | `admin` | Delete the conversation vectors from before v0.5. See below. |
| `POST` | `/api/admin/delete-everything` | `admin` | Delete every conversation and upload. Body: `{"confirm": "delete everything"}`. |
| `GET` | `/api/admin/deletions` | `admin` | What is left to delete, and the last problem. |

### Deleting

Deleting needs an `admin` key and has no undo. The conversations are hidden as soon as the reply arrives, and the rest is deleted in the background. `GET /api/admin/deletions` says `"finished": true` when nothing is left. If a request fails, send it again.

- **One conversation:** the uploaded file stays, and the reply names the one it was last imported from. That file still contains the text.
- **One upload:** the file goes, and every conversation last imported from it. Conversations that a newer upload has too stay, unless it has only an older version of them. If only another upload has them, `POST /api/admin/reindex` imports them from there. Any file that has them brings them back when it is imported, also the same one if you upload it again.
- **Everything:** notebooks and the files they use stay.

A conversation that you deleted by itself stays deleted when you upload an export that contains it. So delete a private conversation that way, and before you delete the upload. To make that possible, MindSpring keeps part of a hash of its ID, and also of the IDs of conversations that you deleted with an upload. Only "delete everything" clears that.

```bash
curl -X DELETE "$MINDSPRING_URL/api/conversations/<id>" -H "Authorization: Bearer $ADMIN_KEY"
```

Some copies are out of reach: D1's own history (7 days on the free plan, 30 on the paid one), text in notebooks, and your own copies of the export. See the [full list](docs/design/deletion.md#what-deleting-does-not-reach).

### Upgrading conversations to v0.5

Conversations are now stored in D1 and in a new Vectorize index. Those from earlier versions have to be imported again, from the uploads that are still in R2. You need the D1 database for this, also if you had left it out before.

1. Before deploying, create the index and the tables:

   ```bash
   npx wrangler vectorize create mindspring-messages --dimensions=512 --metric=cosine
   npx wrangler d1 migrations apply mindspring-db --remote
   ```

2. Deploy, then start the import with an `admin` key:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/reindex" -H "Authorization: Bearer $ADMIN_KEY"
   ```

   It runs in the background, one file at a time, oldest first. Until it has finished, search does not cover everything, and the search page says so. New uploads wait their turn in between.

3. Check progress with a `GET` to the same address. `problem` says why it is waiting, and `last_error` has the error itself. If `problem` says that nothing has happened for two hours, send the `POST` again: it continues where it was. When `phase` is `finished`, look at `incomplete_files`. It lists files that failed or were imported in part, and old records (`conv:…`) that could not be copied. A new `POST` then goes through all files again and tries failed ones again, without storing or embedding unchanged conversations a second time.

4. When you are satisfied, delete the old vectors. Each call handles 50 records. Repeat it with the returned `next_cursor` as `cursor` until `next_cursor` is null:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/reindex/cleanup" \
     -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
     -d '{"cursor": ""}'
   ```

A conversation whose file is no longer in R2 is copied from its old record, as one plain-text message. Importing a file that contains it replaces the copy. The old records stay in KV. Conversations in which only hidden messages, model reasoning, tool output or empty prompts are left are not imported.

### Upgrading notebooks to v0.5

Notebook search now filters inside Vectorize, which needs a metadata index. Content added before that index exists is not searchable until it is written again.

1. Before deploying, create the index. Do this even if you have no notebooks yet, or the first one you add will not be searchable:

   ```bash
   npx wrangler vectorize create-metadata-index mindspring-conversations --property-name=notebook_id --type=string
   ```

2. Deploy. If you already have notebook content, call this with an `admin` key. Each call handles 20 chunks. Repeat it with the returned `next_cursor` as `cursor` until `next_cursor` is null:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/notebook-vectors/rewrite" \
     -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
     -d '{"cursor": ""}'
   ```

`missing` lists chunks that Vectorize does not have. Later runs list them again. To make their text searchable, add the source again; its other chunks are then stored twice. Until you finish, notebook search and chat can leave out older chunks without saying so. Conversation search does not need these steps.

### System

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `GET` | `/api/stats` | `read` | Number of conversations and messages, and the conversation index statistics. |
| `GET` | `/api/health` | `read` | Service health check (D1, both Vectorize indexes, Workers AI). |
| `GET` | `/api/reindex` | `read` | Progress of importing the stored uploads again. |
| `GET` | `/` | public | Service info and endpoint listing (or frontend UI if assets are deployed). |

The full OpenAPI 3.1 specification is in [`openapi.yaml`](openapi.yaml).

Agent-first integration docs are in [`docs/AGENT_API_GUIDE.md`](docs/AGENT_API_GUIDE.md).

## Supported Formats

The upload page takes the export as you downloaded it, one or several files at a time:

- **ChatGPT:** the .zip, or `conversations.json`, or the numbered files that [larger exports](https://help.openai.com/en/articles/9106926-how-to-export-your-chatgpt-data) can have instead
- **Claude:** the .zip, or `conversations.json`. If you get [several .zip files](https://privacy.claude.com/en/articles/9450526-how-can-i-export-my-claude-data), choose them all: the page says which ones have no conversations. If you only get a `manifest.json`, open it and download the files it links to

In a .zip, the page looks for `conversations.json` and for names such as `conversations-000.json`, in any folder. If it finds none, it says so: unpack the .zip and choose the .json files yourself.

Your browser opens the .zip and uploads only the conversations. Images and other files in it are not uploaded. The conversations themselves can hold more than what you typed: Claude puts the text of attached documents in them, and ChatGPT the output of tools. That text is uploaded and searchable. The upload API takes only the JSON files.

Both array (`[{...}, ...]`) and object (`{"key": {...}, ...}`) JSON root formats are supported.

## Large File Handling

MindSpring is designed for large conversation archives (hundreds of MB to 1GB+):

1. **Upload**: Files under 5MB use the simple upload path. Larger files use R2 multipart upload: the frontend sends parts of 50MB, one after the other. The Worker holds one part in memory while it passes it on to R2.
2. **Ingestion**: A streaming JSON parser reads the file from R2 chunk by chunk, extracting conversations without loading the entire file into memory. Peak memory usage is ~2x the largest single conversation object.
3. **Batches**: Conversations are stored 100 at a time, and a long import continues in a new queue message. If the Worker crashes, the queue redelivers the message. What was already stored is recognized as unchanged, so nothing is lost or duplicated.
4. **Embeddings**: Each exchange (a message of yours and the replies to it) becomes one vector, or several if it is longer than 1,500 characters. The model is `@cf/google/embeddinggemma-2` on Workers AI, with 512 dimensions.
5. **Storage**: Conversations and messages are stored in D1, with a full-text index. Vectorize holds the vectors.
6. **Re-import**: Importing a newer export updates the conversations that changed. For the others it only notes that they belong to that export now. An older export does not replace a newer conversation, judged by update time and then by upload time.

## RAG Chat

MindSpring includes a conversational RAG (Retrieval-Augmented Generation) interface that runs on Workers AI. The model is set by the `CHAT_MODEL` variable.

**How it works:**

1. Your question is searched by meaning and by keyword, and the best 8 conversations are used
2. From each, the passage that matched goes into a context window (~4K tokens) as source material
3. The chat model reads the passages and synthesizes an answer
4. The response includes source citations that link to the message in the conversation

**What makes it useful:**

- Surfaces **cross-conversation patterns** — recurring themes, evolving thinking, contradictions
- Supports **multi-turn chat** — follow up on previous answers with up to 4 exchanges of history
- **Collapsible reasoning blocks** — shown when the chosen model puts its reasoning in `<think>` tags
- Every answer cites its **source conversations** with relevance scores, clickable to open the conversation at the message

## Auth Model

API keys have one of three scopes, with hierarchical access:

| Scope | Access |
|-------|--------|
| `read` | Search, chat, browse conversations and notebooks, stats, health |
| `ingest` | Everything in `read` + upload files, create and change notebooks, add sources, create artifacts |
| `admin` | Everything in `ingest` + delete conversations, uploads and notebooks, manage keys, telemetry, maintenance |

**One deployment is one trust boundary.** A key is not tied to a workspace: any `read` key can read every conversation and every workspace in the deployment. A workspace ID only groups notebooks. To keep people's data apart, give each their own deployment.

The first admin key is the `ADMIN_KEY` secret of the Worker. `npm run setup` generates it, and `npx wrangler secret put ADMIN_KEY` replaces it. It needs at least 32 characters, or it is ignored. Use it to create keys with a lower scope, one for each client:

```bash
curl -X POST "$MINDSPRING_URL/api/auth/keys" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name": "my-laptop", "scope": "read"}'
```

These are stored in KV and can be listed and revoked through `/api/auth/keys`. `ADMIN_KEY` is not in that list.

## Telemetry

Every API request and ingestion lifecycle event writes a structured `TelemetryEnvelope` to KV under the `flowlog:` prefix with a 7-day TTL. Envelopes include:

- Request ID, timestamp, HTTP method/path/status
- Duration in milliseconds
- Auth key identity (name, not the raw key)
- Ingestion progress (started, batch_complete, completed, failed)
- Error details with stack traces

Query telemetry via `GET /api/telemetry` (admin scope required).

## Rate Limiting

KV-backed rate limits protect these endpoints. Each group has its own count, for each minute of the clock. KV can be up to a minute behind, so the limits are approximate:

| Endpoint Group | Limit |
|---------------|-------|
| Search / Browse / Conversations | 60 requests/minute per key |
| Chat (RAG) | 20 requests/minute per key |
| Upload status polling | 60 requests/minute per key |
| Uploads | 20 requests/minute per key |
| Notebooks (`/api/v2`) | 30 requests/minute per key |

Responses to accepted keys have these headers, and a `429` also has `Retry-After`:
- `X-RateLimit-Limit` — max requests per window
- `X-RateLimit-Remaining` — requests remaining
- `X-RateLimit-Reset` — unix timestamp when the window resets

## Development

```bash
# Install dependencies
npm install

# Local development: put an ADMIN_KEY in .dev.vars, and create the local tables once
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply DB --local
npx wrangler dev --local

# Type check
npm run type-check

# Run tests
npm test

# Deploy
npm run setup
```

## Project Structure

```
src/
├── index.ts                  — Hono app, middleware wiring, route registration
├── queue.ts                  — Queue consumer: stream-parse → embed → upsert
├── lib/
│   ├── types.ts              — Env bindings, shared interfaces
│   ├── auth.ts               — API key middleware, scope hierarchy
│   ├── telemetry.ts          — Structured event logging to KV
│   ├── rate-limit.ts         — Rate limiter, counts per minute in KV
│   ├── validate.ts           — Request validation (body size, params, uploads)
│   ├── stream-parser.ts      — Zero-dep streaming JSON parser for large files
│   ├── vectorize.ts          — Notebook chunks (Vectorize + KV text)
│   ├── embeddings.ts         — Embeddings for notebook chunks
│   ├── generate.ts           — Workers AI text generation for RAG chat
│   ├── extract.ts            — Conversation text extraction (GPT + Claude)
│   ├── conversation-import.ts — Compare with what is stored, write changes, sync vectors
│   ├── conversation-store.ts — Conversations, messages and chunks in D1
│   ├── conversation-embeddings.ts — Embeddings for conversation chunks and queries
│   ├── conversation-search.ts — Hybrid search, chat passages, similar conversations
│   ├── keyword-search.ts     — Full-text search in D1
│   ├── conversation-reader.ts — Browse and read conversations from D1
│   ├── search-result.ts      — Result format and message links
│   ├── chunk.ts              — One chunk per exchange
│   └── __tests__/            — Unit tests
├── routes/
│   ├── auth.ts               — API key CRUD (admin)
│   ├── upload.ts             — Simple + multipart upload flows
│   ├── search.ts             — Search by meaning and by keyword
│   ├── chat.ts               — RAG chat (retrieve → reason → respond)
│   ├── conversations.ts      — Browse, detail, similar
│   ├── stats.ts              — Collection stats + health check
│   └── telemetry.ts          — Flow log query (admin)
frontend/
├── index.html                — App shell (header, nav, main container)
├── styles.css                — Infrastructure Noir design system
├── app.js                    — Vanilla JS SPA (router, API client, pages)
└── export-zip.js             — Finds the conversations in an export .zip
openapi.yaml                  — OpenAPI 3.1 specification (source of truth)
wrangler.toml                 — Cloudflare Workers configuration + bindings
```

## Configuration

### Environment Variables (`wrangler.toml` vars)

| Variable | Default | Description |
|----------|---------|-------------|
| `CHAT_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Workers AI text generation model used by chat. Cloudflare retires models, so check the [catalog](https://developers.cloudflare.com/workers-ai/models/) if chat reports that yours is gone |

### Cloudflare Bindings

| Binding | Type | Purpose |
|---------|------|---------|
| `UPLOADS_BUCKET` | R2 | Raw conversation file storage |
| `INGESTION_QUEUE` | Queue | Async ingestion job dispatch |
| `KV` | KV Namespace | Auth keys, upload progress, notebook text, telemetry |
| `DB` | D1 | Conversations, messages, their full-text index, and notebooks |
| `AI` | Workers AI | Embedding generation + RAG text generation |
| `VECTORIZE` | Vectorize | Notebook vectors (1024-dim, cosine similarity) |
| `CONVERSATION_INDEX` | Vectorize | Conversation vectors (512-dim, cosine similarity) |
| `ASSETS` | Assets | Static frontend files |

## License

MIT

---

Built by [Stackbilt](https://stackbilt.dev) — MIT License

<p>
  <a href="https://github.com/Stackbilt-dev/mindspring">
    <img src="https://img.shields.io/badge/GitHub-Stackbilt--dev/mindspring-181717?style=for-the-badge&logo=github" alt="GitHub" />
  </a>
</p>
