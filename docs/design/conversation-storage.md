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
| `conversations` | export ID, title, source, times, content hash, `ready` flag |
| `messages` | position, role, time, text. Very long texts are split to stay under D1's 2 MB row limit |
| `messages_fts` | FTS5 index over `messages`, storing no second copy of the text |
| `conversation_chunks` | first and last message position, text hash, and whether the vector for that text is stored. Notebooks already use the name `chunks` |
| `stale_vectors` | vector IDs still to be deleted |

**A cost of FTS5.** Cloudflare does not support exporting a D1 database that has virtual tables, so `wrangler d1 export` stops working, notebooks included. Its workaround is to drop the virtual table, export and recreate it.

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
- The test is small and synthetic. Its single exchanges average 116 characters, and real chunks go up to about 1,500, where today's model did better. So the case for gemma-2 rests on chunks holding one subject, on other languages and on price. 6b repeats it with the finished chunker before release.

**Search.** Vector results and FTS5 results are merged by reciprocal rank fusion, grouped by conversation. An exact-phrase match is a third list, so a pasted error message ranks first. `score` stays the vector similarity and is `null` for a keyword-only hit, which is a breaking change. FTS5's default tokenizer does not split Chinese or Japanese into words, so those rely on the vector side.

**Import, per conversation**

1. Same hash and `ready`: write nothing.
2. Otherwise one `db.batch()`, which is a transaction, replaces the rows and clears `ready`. Chunks with new text are marked as not embedded. Vector IDs that no longer exist are listed as stale, and IDs in use again are taken off that list.
3. Embed and upsert every chunk that is not marked as embedded.
4. Delete the stale vectors. Then one transaction marks the chunks as embedded, clears the stale list and sets `ready`.

A crash at any point leaves `ready` unset, so a retry finishes the work with the same IDs. The marks are stored with the rows, so a retry knows which vectors are missing. Search reads text from D1 and drops hits whose chunk is gone.

An older export does not overwrite a newer conversation: when the stored `update_time` is later, the conversation is skipped and reported. Queues does not guarantee order and runs consumers in parallel by default, so two exports could pass this check together. The consumer therefore runs one at a time (`max_concurrency = 1`). A conversation without any time counts as updated at the moment of import, so this check does not protect it.

**Large files.** A consumer run gets 15 minutes, and 30 seconds of CPU unless configured. A run stops after 10 batches and queues a message with the byte offset where the next one starts reading and the file's root type, and the counts of what was skipped. The CPU limit stays at its default: parsing 100 MB took about 0.9 seconds of CPU in Node.

**Upgrade.** The Worker never deletes uploads from R2, so an admin-only, resumable endpoint queues the stored conversation exports for import again. Files uploaded for notebooks are left out. The order does not matter, because of the check above. The page shows progress, because search covers only what has been re-imported.

**Cleanup.** For a conversation whose file is gone from R2, the KV record `conv:<id>` is the only full copy. So:

- The reindex copies such a conversation from KV into D1. It is stored as one message, because the old record is plain text.
- Cleanup is a separate step, run when the user is satisfied. It deletes an old record only after checking that D1 has that conversation and it is `ready`. Everything else is kept and listed.
- Notebook chunks share the `conv:` prefix in KV and the old vector index. Cleanup leaves them alone.

## Pull requests

1. **6a** schema, chunking, import and re-import
2. **6b** hybrid search and links to messages
3. **6c** reindex and cleanup

They must be released together: after 6a, new imports are not in the old search. 6b also decides what search shows for a conversation that is not `ready`.

## Checked, and not checked

- FTS5 on local SQLite, 5,000 filler rows and one error message: the message came first as a phrase and as separate words.
- Not checked: search quality on real conversations, how D1 bills the FTS5 index's own rows, and a large import on the free plan. Its limits include 10 ms of CPU per request and, for D1, 100,000 rows written a day, 500 MB per database and 50 queries per run. Indexes add written rows.

## Decisions

The maintainer approved a separate index for conversations, embeddinggemma-2 at 512 dimensions, and never replacing a newer conversation with an older export.
