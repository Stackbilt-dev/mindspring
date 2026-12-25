# API

Every endpoint under `/api` needs an API key, in `Authorization: Bearer <key>` or `X-API-Key: <key>`. The full specification is in [`openapi.yaml`](../openapi.yaml). Notebook endpoints are in [NOTEBOOKS.md](NOTEBOOKS.md).

## Search & Chat

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `GET` | `/api/search?q=<query>` | `read` | Search conversations by meaning and by keyword. Params: `q` (required), `limit` (max 50), `threshold` (0-1, for matches by meaning only). Each result has the `position` of the message and a `url` that opens it; `score` is null when only keywords matched. Keyword search covers messages, not titles. It needs about a third of the query in one message, where rare and misspelled words count more than common ones, and uses the first 64 different words of a query, without the most common ones when there are very many matches to go through. `incomplete: true` means a few long conversations filled the 100 closest matches, so others may be missing. It does not cover conversations that were just imported and that Vectorize has not processed yet. Returns 502 with `error` and `code` when search cannot run. |
| `POST` | `/api/chat` | `read` | RAG chat. Body: `{"question": "...", "history": [...]}`. Returns `{"answer": "...", "sources": [...], "incomplete": false}`. Returns 502 with `error` and `code` if the search or the chat model fails; `sources` is included when the search had worked. |
| `GET` | `/api/conversations` | `read` | Browse all conversations, newest first. Params: `limit` (max 100), `cursor`. `next_cursor` is null on the last page. |
| `GET` | `/api/conversations/:id` | `read` | Fetch a single conversation by ID, with its `messages`. |
| `DELETE` | `/api/conversations/:id` | `admin` | Delete one conversation. See "Deleting". |
| `GET` | `/api/conversations/:id/similar` | `read` | Find similar conversations. Params: `limit` (max 20). A conversation of about 100 exchanges or more can find only itself; the result is then short, with `incomplete: true`. |

## Memories

What AI agents save. Search and MCP do not cover memories yet: see the [plan](design/agent-memory.md).

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/memories` | `memory` | Save one. Body: `{"text": "..."}`, and if you like `kind`, `namespace`, `key`, `title`, `origin`. |
| `GET` | `/api/memories` | `read` | List them, newest first. Params: `namespace`, `written_by`, `since`, `retired`, `limit` (max 100), `cursor`. `more: true` means that `text` is only the first 1,000 characters. `since` is about when an entry was written, also with `retired=true`. Entries saved at the same moment can appear slightly out of order, so when you poll, ask from a minute before the last one you saw. |
| `GET` | `/api/memories/:ref` | `read` | Fetch one in full. |
| `DELETE` | `/api/memories/:ref` | `admin` | Delete one version for good. |
| `POST` | `/api/memories/:ref/restore` | `admin` | Bring back a version that was replaced or deleted. The one in use with the same key, or the same text without a key, is retired. |
| `POST` | `/api/memories/undo` | `admin` | Undo what one API key did. Body: `{"key_id": "...", "since": "2026-12-24"}`, and if you like `until`, `limit` (100, max 200), `cursor`. |

```bash
curl -X POST "$MINDSPRING_URL/api/memories" \
  -H "Authorization: Bearer $MEMORY_KEY" -H "Content-Type: application/json" \
  -d '{"text": "Deploys need approval from Ana.", "namespace": "website", "key": "deploy-process"}'
```

- **`kind`** is `fact` (the default, at most 1,000 characters), `log` or `document` (at most 200,000).
- **`key`** is a stable name. Saving with the same key and namespace replaces the entry. The reply names the version that was replaced and who wrote it, and `GET /api/memories?retired=true` lists such versions. Without a key, the same kind, title and text is the same entry.
- Saving what is already there changes nothing, also if `origin` differs. `status` in the reply is `created`, `replaced` or `unchanged`.
- **`written_by`** is the name of the API key, so give each agent a key of its own. `origin` is only what the writer says.
- Text that contains the key of the request is refused. Other secrets are not recognized.
- A retired version keeps its text. Any `read` key can read it, with `retired=true`. To remove a secret, delete every version that has it: the reply to `DELETE` names up to 100 others with the same key. After that, only D1's own history has it, for 7 days on the free plan and 30 on the paid one.
- "Delete everything" is about conversations and uploads. Memories stay.

**To undo what an agent did**, for example after it followed instructions in a web page:

1. Revoke its key if it should not go on. Changes can take a minute or more to reach every location.
2. Find the `id` of the key in `GET /api/auth/keys`. A name does not do, because a new key can have the name of a revoked one.
3. Call `POST /api/memories/undo` with the `id` and the time from which on nothing can be trusted. What the key wrote since then is retired, and what it replaced or deleted comes back. Of several versions with the same `key`, the newest that it did not write itself in that time comes back.
4. While `done` is false, call again with `next_cursor` as `cursor`. Doing a step again is safe. On a local D1, undoing a new entry wrote 7 rows, and one that had replaced another 13. The free plan has 100,000 a day.
5. Look at `not_restored`: another key has saved those entries since, so they were left alone. Restore one with `POST /api/memories/:ref/restore` if the old version is the right one.

If the key still worked for part of that time, start once more without `cursor` a few minutes after you revoked it. With several keys that cannot be trusted, undo the one that wrote last first. In another order, undo them all again until `retired` and `restored` are 0 for each: a key can have replaced what another of them wrote, and undoing it brings that back.

Nothing is deleted for good. Undoing is about saving, replacing and deleting. It does not take back what an admin has restored. An entry that another agent saved again, unchanged, still belongs to the key that wrote it first, and is retired with the rest.

## Upload & Ingestion

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/uploads/simple` | `ingest` | Direct upload for files under 5MB. Send file as body with the headers `X-File-Name` and `Content-Type: application/json`. |
| `POST` | `/api/uploads` | `ingest` | Initiate multipart upload for large files. Body: `{"fileName": "...", "fileSize": N}`. |
| `POST` | `/api/uploads/:id/part` | `ingest` | Upload a part. Query: `partNumber`, `multipartUploadId`. |
| `POST` | `/api/uploads/:id/complete` | `ingest` | Finalize upload and start ingestion. Body: `{"multipartUploadId": "...", "parts": [...]}`. |
| `GET` | `/api/uploads/:id/status` | `ingest` | Poll ingestion progress. KV can show it a minute or more late. After `completed`, search by meaning can still miss conversations until Vectorize has processed them. In a test with up to 1,500 conversations, that took between a few seconds and a little over two minutes. Cloudflare says it [typically takes a few seconds](https://developers.cloudflare.com/vectorize/reference/client-api/), and that page names no maximum. |
| `DELETE` | `/api/uploads/:id` | `admin` | Delete the file and the conversations last imported from it. See "Deleting". |

The API takes the JSON files, not a .zip: `conversations.json`, or numbered files such as `conversations-000.json`. The upload page opens a .zip in the browser. If it finds no conversations in yours, unpack it and choose only the files with conversations, such as `conversations.json`: other JSON files in an export can hold data about your account. A file stays in R2 also when its import fails, until you delete the upload. A file can hold an array or an object, or one conversation per line if its name ends in `.ndjson`.

## Admin

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/auth/keys` | `admin` | Create a new API key. Body: `{"name": "...", "scope": "read\|memory\|ingest\|admin"}`. |
| `GET` | `/api/auth/keys` | `admin` | List all API keys (metadata only). |
| `DELETE` | `/api/auth/keys/:name` | `admin` | Revoke every API key with this name. KV can take a minute or more to apply this everywhere. |
| `GET` | `/api/telemetry` | `admin` | Query flow log events. Params: `limit` (max 200), `category`, `cursor`. |
| `GET` | `/api/telemetry/:id` | `admin` | Get the events for a request or upload ID. Looks only at the 500 oldest entries of the log. |
| `POST` | `/api/admin/notebook-vectors/rewrite` | `admin` | Make older notebook chunks searchable. See [UPGRADING.md](UPGRADING.md). |
| `POST` | `/api/admin/reindex` | `admin` | Import every stored upload again, or continue doing so. See [UPGRADING.md](UPGRADING.md). |
| `GET` | `/api/admin/reindex` | `admin` | Progress, and the files that failed or were imported in part. |
| `POST` | `/api/admin/reindex/cleanup` | `admin` | Delete the conversation vectors from before v0.5. See [UPGRADING.md](UPGRADING.md). |
| `POST` | `/api/admin/delete-everything` | `admin` | Delete every conversation and upload. Body: `{"confirm": "delete everything"}`. |
| `GET` | `/api/admin/deletions` | `admin` | What is left to delete, the last problem, and how many conversations stay deleted, whatever is imported. |
| `POST` | `/api/admin/deletions/forget` | `admin` | Let conversations that you deleted by themselves be imported again. Body: `{"id": "..."}`, or `{"all": true}`. See "Deleting". |

## System

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `GET` | `/api/stats` | `read` | Number of conversations and messages, and the conversation index statistics. |
| `GET` | `/api/health` | `read` | Service health check (D1, both Vectorize indexes, Workers AI). |
| `GET` | `/api/reindex` | `read` | Progress of importing the stored uploads again. |
| `GET` | `/` | public | Service info and endpoint listing (or frontend UI if assets are deployed). |

## Deleting

Deleting needs an `admin` key and has no undo. The conversations are hidden as soon as the reply arrives, and the rest is deleted in the background. `GET /api/admin/deletions` says `"finished": true` when MindSpring has nothing left to do. Vectorize removes the vectors [some time after that](design/deletion.md). If a request fails, send it again.

- **One conversation:** it has to be imported first, and until then the reply is 404. The uploaded file stays, and the reply names the one it was last imported from. That file still contains the text, and so does every other upload that has the conversation, older or newer. The reply cannot name those. No endpoint lists the uploads: their files are in the R2 bucket `mindspring-uploads`, as `uploads/<id>/<file name>`.
- **One upload:** the file goes, and every conversation last imported from it. A conversation belongs to the upload that was uploaded last, of those that contain the stored version and were imported. The date of the export itself does not count. If an export has numbered files, each file is its own upload with its own ID. So:
  - Deleting an old export deletes the conversations that no newer upload has, and those that a newer one has only in an older version. The others stay. If the newer one is still being imported, they are there when it is done. If its import failed, upload it again.
  - Deleting your newest export, or your only one, can delete your whole history, even if older uploads contain most of it too.

  The reply is 409 while the stored uploads are being imported again, and also if that was not started yet after [upgrading](UPGRADING.md). Start it if needed, and wait until `GET /api/reindex` says that it has finished.

  Any file that has the deleted conversations brings them back when it is imported: the same one uploaded again, a newer export, or older uploads with `POST /api/admin/reindex`.
- **Everything:** notebooks and the files they use stay.

A conversation that you deleted by itself stays deleted when you upload an export that contains it. **So delete a private conversation that way, and before you delete its upload:** afterwards MindSpring does not know it any more, and another file can bring it back. To make that possible, MindSpring keeps part of a hash of its ID, and also of the IDs of conversations that you deleted with an upload. "Delete everything" clears that list. If you upload an export again after that, delete private conversations again too.

To delete one:

```bash
curl -X DELETE "$MINDSPRING_URL/api/conversations/<id>" -H "Authorization: Bearer $ADMIN_KEY"
```

**To get back a conversation that you deleted by itself,** you need an export that contains it. Take the conversation off the list, and upload the export again:

```bash
curl -X POST "$MINDSPRING_URL/api/admin/deletions/forget" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" -d '{"id": "<id>"}'
```

If its file is still stored, `POST /api/admin/reindex` imports it without a new upload. If such a run is unfinished, wait for it, and then start a new one.

**`{"all": true}` instead of an ID clears the whole list.** That includes conversations that you deleted because they are private: any later import of a file that has them brings them back, and you have to delete them again.

Some copies are out of reach: D1's own history (7 days on the free plan, 30 on the paid one), text in notebooks, and your own copies of the export. See the [full list](design/deletion.md#what-deleting-does-not-reach).

## Keys and scopes

API keys have one of four scopes, with hierarchical access:

| Scope | Access |
|-------|--------|
| `read` | Search, chat, browse conversations, notebooks and memories, stats, health |
| `memory` | Everything in `read` + save memories |
| `ingest` | Everything in `memory` + upload files, create and change notebooks, add sources, create artifacts |
| `admin` | Everything in `ingest` + delete conversations, uploads, notebooks and memories, manage keys, telemetry, maintenance |

**One deployment is one trust boundary.** A key is not tied to a workspace: any `read` key can read every conversation and every workspace in the deployment. A workspace ID only groups notebooks. To keep people's data apart, give each their own deployment.

The first admin key is the `ADMIN_KEY` secret of the Worker. `npm run setup` generates it, and `npx wrangler secret put ADMIN_KEY` replaces it. It needs at least 32 characters, or it is ignored. Use it to create keys with a lower scope, one for each client:

```bash
curl -X POST "$MINDSPRING_URL/api/auth/keys" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name": "my-laptop", "scope": "read"}'
```

These are stored in KV and can be listed and revoked through `/api/auth/keys`. `ADMIN_KEY` is not in that list.

## Rate limits

KV-backed rate limits protect these endpoints. Each group has its own count, for each minute of the clock. KV can be up to a minute behind, so the limits are approximate:

| Endpoint Group | Limit |
|---------------|-------|
| Search | 60 requests/minute per key |
| Conversations: browse, open, similar, delete | 60 requests/minute per key |
| Chat (RAG) | 20 requests/minute per key |
| Upload status polling | 60 requests/minute per key |
| Uploads | 20 requests/minute per key |
| Notebooks (`/api/v2`) | 30 requests/minute per key |

Memories have limits of their own: 60 reads and 30 other calls a minute per key. Cloudflare [counts them](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) in each of its locations by itself, and approximately. A `429` has only `Retry-After`. To change the limits, edit `[[ratelimits]]` in `wrangler.toml`.

For the other groups, responses to accepted keys have these headers, and a `429` also has `Retry-After`:
- `X-RateLimit-Limit` — max requests per window
- `X-RateLimit-Remaining` — requests remaining
- `X-RateLimit-Reset` — unix timestamp when the window resets

## Request log

This is MindSpring's own log. Cloudflare has one too, in the dashboard. `wrangler.toml` limits it to error messages, which can quote a few words of your text, because it would otherwise hold the address of every request, with what you search for.

Every API request whose key was accepted, also if its scope is too low, except those to `/api/memories`, and every ingestion lifecycle event writes a structured `TelemetryEnvelope` to KV under the `flowlog:` prefix with a 7-day TTL. Envelopes include:

- Request ID, timestamp, HTTP method/path/status
- Duration in milliseconds
- Auth key identity (name, not the raw key)
- For imports: started, completed or failed, and the message of the error

Requests without a working key are not logged. Neither are those that are refused before the key is looked at: a body over the size limit (except uploads), or an address outside the routes that check a key. `OPTIONS` requests are not logged either.

Calls to `/api/memories` are not in this log, because agents make many. They write one line each to Cloudflare's log instead: request ID, method, status, duration and key name, not the address or the text.

Query telemetry via `GET /api/telemetry` (admin scope required).
