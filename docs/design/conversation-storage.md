# Conversation storage, chunking and re-import

**Status: approved on 2026-12-21. The three pull requests listed below build it.** Limits and prices were read on developers.cloudflare.com on 2026-12-21.

## Problem

- Each conversation is one vector from a model that accepts 512 tokens, so most of a long conversation cannot be found.
- Importing a newer export changes nothing for conversations that are already stored.
- Each conversation costs three KV writes. The free plan allows 1,000 a day.

## Design

**Storage (D1).** KV keeps API keys, upload progress and telemetry.

| Table | Holds |
|---|---|
| `conversations` | ID, title, source, times, content hash, the upload it came from and when that was made, `ready` flag. Without an ID in the export, the ID is derived from the content, so a retry finds the same one |
| `messages` | position, role, time, text. Very long texts are split to stay under D1's 2 MB row limit |
| `messages_fts` | FTS5 index over `messages`, storing no second copy of the text |
| `conversation_chunks` | first and last message position, text hash, and whether the vector for that text is stored. Notebooks already use the name `chunks` |
| `stale_vectors` | vector IDs still to be deleted |

**A cost of FTS5.** Cloudflare does not support exporting a D1 database that has virtual tables, so `wrangler d1 export` stops working, notebooks included. Its workaround is to drop the virtual table, export and recreate it. Here that also means recreating the triggers and running the FTS5 `rebuild` command, or keyword search stays empty. Imports fail while the table is gone.

**Chunks.** One chunk is one exchange: a user message and the replies to it. An exchange over about 1,500 characters is split, with overlap. A result links to `conversation + message position`. Vector IDs are `<32 hex characters>:<n>`, well under the 64-byte limit.

**A separate vector index for conversations.** Notebooks stay in the current index with their current model, so they need no re-embedding. It also ends the compromise in #15 where notebook chunks can crowd out conversations.

**Embedding model: embeddinggemma-2 at 512 dimensions.** Compared on Workers AI on 2026-12-21 with 42 made-up questions over 84 passages. Each answer had a decoy on the same subject, and the questions avoid the original wording. In eight pairs the question and the passage are in different languages. The table counts how often the right passage came first.

| Passage length | bge-large (today) | bge-m3 | gemma-2, 768 | gemma-2, 512 | gemma-2, 256 |
|---|---|---|---|---|---|
| one exchange, no filler | 30 | 32 | **40** | **40** | **40** |
| about 380 characters, unrelated talk around it | **33** | 30 | 29 | 29 | 25 |
| about 650 characters, same | **33** | 28 | 30 | 29 | 27 |
| about 1,180 characters, same | **30** | 27 | 29 | 25 | 22 |
| of those, the 8 across languages, by row | 1, 2, 2, 1 | 8, 7, 6, 7 | 8, 7, 7, 5 | 8, 6, 6, 5 | 8, 5, 5, 3 |

- What a chunk contains matters more than the model: mixing in unrelated talk cost gemma-2 at 512 dimensions 11 to 15 of its 40 first places. So a chunk is one exchange.
- With mixed chunks, today's model is the best for English. It finds little across languages, accepts only 512 tokens and costs $0.204 per million tokens, against $0.0017 for gemma-2 and $0.012 for bge-m3.
- 512 dimensions did as well as 768 on single exchanges and lost less than 256 on mixed ones. The free 5 million stored dimensions hold 9,765 such vectors, less whatever notebooks and the old conversation vectors use.
- gemma-2 got the task prefixes its model page describes. The bge models got none.
- The test is small and synthetic. Its single exchanges average 116 characters, and real chunks go up to about 1,500, where today's model did better. So the case for gemma-2 rests on chunks holding one subject, on other languages and on price. It has to be repeated with the finished chunker before release. That is still open, because it needs a real account.

**Search.** Vector results and FTS5 results are merged by reciprocal rank fusion, grouped by conversation. For a query of three words or more, conversations that contain it as an exact phrase come before the merged list if there are at most 10, so a pasted error message ranks first and a common phrase does not take over. A message has to contain a third of the query to be a keyword match, with rare words weighing more, or ordinary questions would match on words like "what". When the words of a query occur more than 500,000 times in total, the most common ones are ignored. `score` stays the vector similarity and is `null` for a keyword-only hit, which is a breaking change. FTS5's default tokenizer does not split Chinese or Japanese into words, so those rely on the vector side.

**Import.** Conversations are handled 100 at a time, and the rows of all 100 go into one `db.batch()`. A run handles up to 1,000, and D1 allows 1,000 queries per run on the paid plan and 50 on the free one. For each conversation:

1. Same hash and `ready`: write nothing, unless its update time is later. Then only that time is stored, so that an older export cannot replace it later.
2. Otherwise one `db.batch()`, which is a transaction, replaces the rows and clears `ready`. Chunks with new text are marked as not embedded. Vector IDs that no longer exist are listed as stale, and IDs in use again are taken off that list.
3. Embed and upsert every chunk that is not marked as embedded.
4. Delete the stale vectors. Then one transaction marks the chunks as embedded, clears the stale list and sets `ready`.

A crash at any point leaves `ready` unset, so a retry finishes the work with the same IDs. The marks are stored with the rows, so a retry knows which vectors are missing. When the queue's three retries run out, the conversation stays not `ready` until it is imported again. Search reads text from D1 and drops hits whose chunk is gone.

An older export does not overwrite a newer conversation. Versions are compared by update time, then by when the file was uploaded:

- The update time is the export's own. Without one it is the time of the newest message, then the creation time, then "unknown", which is older than any known time.
- With equal times, the later upload wins. This covers exports that only carry a creation time.
- The older version is skipped and reported as `older_version`.

Queues does not guarantee order and runs consumers in parallel by default, so two exports could pass this check together. The consumer therefore runs one at a time (`max_concurrency = 1`).

**Large files.** A consumer run gets 15 minutes, and 30 seconds of CPU unless configured. A run stops after 10 batches and queues a message with the byte offset where the next one starts reading and the file's root type, and the counts of what was skipped. The CPU limit stays at its default: parsing 100 MB took about 0.9 seconds of CPU in Node.

**Upgrade.** The Worker never deletes uploads from R2. An admin-only, resumable endpoint queues every stored upload for import again, with its original upload time, so the comparison above gives the same result in any order. It tracks its own progress, because the import ignores uploads that are already `completed`. Files also used by a notebook are included. A file without conversations, such as notebook text, is noted and is not a failure. The page shows progress, because search covers only what has been re-imported.

**Conversations whose file is gone.** For these the KV record `conv:<id>` is the only full copy. After all files are done, the reindex copies into D1 only the conversations D1 does not have. Each becomes one plain-text message marked as an old copy, because the old record has no message structure. Old records are not compared by time: the previous version stored the import time for Claude conversations. Any later file import replaces an old copy, whatever its time.

**Cleanup.** A separate step, run when the user is satisfied, removes the old conversation vectors for conversations that are `ready` in D1. **It does not delete the old KV records.** They may hold a version that no stored file has, and their dates cannot settle which is newer. They go when the user deletes a conversation or everything (PR 7). Notebook chunks share the `conv:` prefix and the old index, and are left alone.

## Pull requests

1. **6a** schema, chunking, import and re-import
2. **6b** hybrid search and links to messages. Every reader moves to D1: search, chat, browse, the conversation page, similar, stats and health
3. **6c** reindex, copying old records, and cleanup

They must be released together: after 6a, new imports are not in the old search. A conversation that is not `ready` is found by keyword at once. It is found by meaning only through chunks whose vector is stored for their current text.

## Checked, and not checked

- FTS5 on local SQLite, 5,000 filler rows and one error message: the message came first as a phrase and as separate words.
- Not checked: search quality on real conversations, how D1 bills the FTS5 index's own rows, and a large import on the free plan. Its limits include 10 ms of CPU per request and, for D1, 100,000 rows written a day, 500 MB per database and 50 queries per run. Indexes add written rows.

## Decisions

The maintainer approved a separate index for conversations, embeddinggemma-2 at 512 dimensions, and never replacing a newer conversation with an older export.
