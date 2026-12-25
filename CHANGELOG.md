# Changelog

Notable changes to MindSpring. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Upgrade steps

`npm run setup` creates the indexes and tables that the second and third step are about, and deploys. The export, the rewrite of notebook content and the import of stored uploads are still up to you.

- Export your database before you start. D1 cannot import an export that is made afterwards. The command is in docs/UPGRADING.md, and so is what to do if the update stops with `duplicate column name: deleted_at`.
- Create the `notebook_id` metadata index before you deploy, even if you have no notebooks yet. If you already have notebook content, then run the rewrite endpoint. See "Notebooks" in docs/UPGRADING.md. Until then, notebook search and chat leave out older content, and say so only when they find nothing at all.
- Create the new conversation index **and its two metadata indexes**, then apply the database migrations, all before you deploy. The commands are in "Conversations" in docs/UPGRADING.md.
- After deploying, start importing your stored uploads again with `POST /api/admin/reindex` and an `admin` key. Search, chat and browse cover only what has been imported again. See "Conversations" in docs/UPGRADING.md.

### Breaking

- **A `read` key can no longer create or change anything.** Creating or changing a notebook, adding a source and creating an artifact need `ingest`, and deleting a notebook needs `admin`. Every notebook route used to accept a `read` key. A client that writes with a `read` key now gets 403: give it an `ingest` key. Reading, notebook search, workspace search and notebook chat still need only `read`.

### Fixed

- Updating a database that has only the first migration of v0.4 stops when there is notebook content. It used to delete that content and report success. See "Notebooks" in docs/UPGRADING.md.
- A page no longer loses what you typed when a search, an answer or the progress of an import arrives for another page.
- Each group of endpoints has its own rate limit. All of them shared one count, some requests counted twice, and asking for the progress of an import counted as an upload, so the documented limits did not apply.
- A revoked API key no longer works again because a request with it was still running. Look at `GET /api/auth/keys` for keys you had revoked that say `"revoked": false`, and revoke them again. This revokes every key with that name, so if a newer key has the same name, create one with another name first.
- The key list includes keys that were written to KV by hand, and they can be revoked by name. A name that a working key has can no longer be used for a second one, which made the first impossible to revoke.
- Importing the stored uploads again no longer brings back conversations from before v0.5 when their file was imported completely by an earlier run and is gone from R2 since.
- The source of a conversation, health check names, the vector count, upload status text and the shortened API key are now escaped on the pages of the frontend.
- Notebook search, workspace search and `/api/search` no longer ask Vectorize for more than its limit of 50 results. `/api/search` accepts a `limit` of at most 50, not 100 as documented before.
- Listing notebooks no longer pairs every source with every chunk to count them, which took seconds for a notebook with 1,000 sources and could run out of memory. Checking that a notebook exists no longer calculates them.
- Notebook search looks only inside the requested notebooks. It used to search everything and filter afterwards, which lost results.
- Notebook chat no longer answers from the newest chunks, with an invented score of 1, when search fails or finds nothing.
- When search cannot run, every search and chat endpoint returns 502 with the reason and a `code`: `search_failed`, or the Workers AI reason when embedding the query failed. The search page shows the error instead of leaving earlier results on screen.
- Conversation search, chat, "similar" and browse leave out notebook chunks. `incomplete: true` says when a few long conversations filled the closest 100 matches, so that others may be missing. The search, chat and conversation pages show it.
- Browse and "similar" return 400 for a `limit` that is not a positive number, and browse for a `cursor` it did not return.
- `/api/health` logs the reason a check failed.
- Notebook and workspace search return 400 for a `threshold` that is not a number from 0 to 1. They used to return no results.
- Notebook chat returns 404 for a notebook that is not in the workspace, and its citations carry the real source ID.
- ChatGPT imports keep every text part of a message and mark images as `[Image]`. A message whose first part was an image used to be dropped.
- ChatGPT imports follow the branch you kept. Regenerated replies and earlier versions of edited prompts used to be indexed as if they were part of the conversation. If nothing is said on that branch, the newest one on which something is said is imported.
- Claude imports read text blocks when a message has no `text`, and include the text of attachments, labeled `[Attachment: name]`.
- A failure to embed or store a batch now makes the queue retry the import. It used to be logged as a JSON parse error, and the import finished as `completed` without up to 100 conversations.
- An upload that will be retried stays `processing`, with the reason in `errorMessage`. It is `failed` only when no retry is left. A notebook job that runs out of retries is now marked `failed` too.
- A retried import no longer skips a batch when earlier items in the file were unreadable.
- A file that ends early is reported. Its last conversation used to disappear silently. A file with no conversations fails instead of completing.
- Chat no longer uses a model that Cloudflare retired on 2026-11-20.
- When Workers AI fails or returns nothing, including when the daily allowance is used up, `/api/chat` returns 502 with the reason, a `code` and any search results, and the chat page shows them. Notebook chat adds an `error` field and gives the real reason instead of "temporarily unavailable".
- When the model fails, creating a notebook artifact returns 502 and saves nothing. It used to return 201 and save the failure message as the artifact.
- An answer that reaches the response limit says that it is cut off, for models that report it (`finish_reason`), such as the default one.
- The chat page sends earlier answers with a follow-up question. It had been sending only the questions.
- CI now runs. GitHub had rejected `ci.yml` since it was added, because a job-level `if` used the `secrets` context, so type-check and tests had not been running on pushes or pull requests.
- The live v2 smoke test runs only on pushes to `main`. It skips when no credentials are configured and fails when only one of the two is set.

### Added

- Memories: agents save what a later session should know with one call, `POST /api/memories`. An entry with a `key` is replaced when it is saved again, and the old version is kept. Listing and reading need `read`, saving the new key scope `memory`, deleting for good `admin`. With an `admin` key you can bring back an old version, and undo everything that one API key saved, replaced or deleted since a time. Search does not cover memories yet. See [Memories](docs/API.md#memories).
- The upload page takes the export .zip from ChatGPT or Claude, and several files at once, such as `conversations-000.json`, `conversations-001.json` and so on. Your browser opens the .zip and uploads only the conversations. When the limit on requests is reached, the page waits and goes on.
- `npm run setup` creates everything MindSpring needs in your Cloudflare account, applies migrations and deploys. It can be run again to update.
- The first admin key is the `ADMIN_KEY` secret of the Worker, set when it is deployed, instead of a record you write to KV by hand. Keys that are in KV keep working.
- Deleting. `DELETE /api/conversations/:id` deletes one conversation, `DELETE /api/uploads/:id` an uploaded file and the conversations last imported from it, and `POST /api/admin/delete-everything` all conversations and uploads. All need an `admin` key. Conversations that were deleted by themselves stay deleted when an export contains them again, and the upload status counts them as `deleted`. Those deleted with an upload come back when another file that has them is imported. `GET /api/admin/deletions` shows what is left. `POST /api/admin/deletions/forget` lets conversations that were deleted by themselves be imported again. See [Deleting](docs/API.md#deleting) for what this does not reach.
- `POST /api/admin/reindex` imports every stored upload again, one file at a time, oldest first. It continues after a crash, waits when the daily Workers AI allowance is used up, and then copies the conversations whose file is gone from their old records. `GET /api/reindex` and the search page show progress. `POST /api/admin/reindex/cleanup` deletes the old conversation vectors afterwards.

### Changed

- The web page loads its fonts from your deployment. It used to load them from Google, which saw your IP address and the address of your deployment.
- Cloudflare's own log keeps only error messages, for up to 7 days. They can quote a few words of your text. By default it also holds the address of every request, with what you searched for, and headers with IP addresses. To change this, edit `[observability]` in `wrangler.toml`.
- The README is about searching your conversations. The API is in docs/API.md, the upgrade steps in docs/UPGRADING.md, and notebooks, which are now marked as experimental, in docs/NOTEBOOKS.md.
- `wrangler.toml` has no resource IDs. Wrangler keeps using the KV namespace of the Worker that is deployed, and its D1 database if that has the name in `wrangler.toml`. If you changed this file, read [UPGRADING.md](docs/UPGRADING.md) first.
- The variables `EMBEDDING_MODEL`, `EMBEDDING_DIMENSION` and `BATCH_SIZE` are gone. The code did not read them.
- Search combines meaning and keywords. A query of three words or more that appears word for word in at most 10 conversations puts those first, so a pasted error message finds its conversation. Otherwise a message is a keyword match only if it has about a third of the query, where rare words count more.
- **Breaking:** in conversation search, "similar" and chat sources, `score` is `null` when only keywords matched. Results are not sorted by `score`. Clients that calculate with it must handle `null`.
- **Breaking:** browse returns the newest conversations first, and cursors from earlier versions return 400. `/api/health` has the checks `database`, `conversations`, `notebooks` and `ai` instead of `vectorize` and `ai`.
- Search results and chat sources have a `position` and a `url` that open the conversation at the message that matched. `/api/conversations/:id` also returns `messages`.
- Chat gives the model the passage that matched instead of the start of the conversation.
- "Similar" uses the stored vectors and no longer calls Workers AI.
- `/api/stats` counts conversations and messages. Its `description` is now that of the conversation index.
- Conversations and messages are stored in D1, with one vector per exchange instead of one per conversation. Only the first 512 tokens of a conversation used to be searchable by meaning. Each vector also holds the date of its passage and the source (ChatGPT or Claude), with metadata indexes, for filters in a later version.
- Importing a newer export updates the conversations that changed, and removes what is gone from them. For the others it only notes that they are in this export too, so that deleting an older one keeps them. It used to skip every conversation it knew.
- An older export does not replace a newer conversation. They are compared by update time, then by upload time, and the upload status counts the older one as `older_version`.
- Imports run one at a time (`max_concurrency = 1`), and a long one continues in new queue messages.
- When Workers AI fails during an import, the upload status gives the same reasons as search and chat.
- The upload status has `indexedConversations` and `skipped`, with counts by reason for everything left out, and the upload page shows them. A `chat_export` source lists what it left out in its job's `errorMessage`, also when the job completed.
- Messages that ChatGPT hides, model reasoning, and Claude tool calls and results are not indexed.
- The chat model is set by the new `CHAT_MODEL` variable. The default is `@cf/google/gemma-4-26b-a4b-it`.
- CI uses Node 24 and also checks that the Worker bundles (`wrangler deploy --dry-run`). Wrangler now needs Node 22.19 or later.
- Upgraded the Charter development tool from 0.12.1 to 3.0.3. `CLAUDE.md` and `AGENTS.md` are now compiled from `.ai/`, and CI fails when they are stale, a file is over its line limit, or a scanned file has a one-line empty `catch` or a common Node built-in import.
- **If you keep a personal `CLAUDE.md` or `AGENTS.md` in the repository root, move it to `CLAUDE.local.md` before you pull.** Both were gitignored and are now tracked, and Git overwrites ignored files without a warning.
- Governance commit trailers are optional.

### Security

- Requests without a working key no longer write to the request log. Anybody who knew the address could use up the daily KV writes of the free plan, or cause costs on the paid one. So the log does not show failed attempts any more, nor requests that are refused before the key is looked at.
- Updated Hono, Wrangler and Vitest within their existing version ranges to clear the advisories `npm audit` reported for them.
