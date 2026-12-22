# Conversation storage, chunking and re-import

**Status: proposal. Nothing here is built.** Limits and prices were read on developers.cloudflare.com on 2026-12-21.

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
| `chunks` | first and last message position, text hash |
| `stale_vectors` | vector IDs still to be deleted |

**Chunks.** Whole messages are packed up to about 2,000 characters. Only a longer message is split, with overlap. A result links to `conversation + message position`. Vector IDs are `<32 hex characters>:<n>`, well under the 64-byte limit.

**A separate vector index for conversations.** Notebooks stay in the current index with their current model, so they need no re-embedding. It also ends the compromise in #15 where notebook chunks can crowd out conversations.

**Embedding model.** Both candidates accept far more than one chunk.

| | bge-m3 | embeddinggemma-2 |
|---|---|---|
| Price per million tokens | $0.012 | $0.0017 |
| Dimensions | not on Cloudflare's page; 1,024 expected | 768, or 512 / 256 / 128 |
| Vectors in the free 5 million dimensions | 4,882 at 1,024 | 6,510 at 768; 19,531 at 256 |
| Languages | multilingual | not stated on Cloudflare's page |

I recommend a short comparison on synthetic conversations before choosing, and embeddinggemma-2 at 768 if it finds as much. Vector storage, not embedding price, is what a free account runs out of first.

**Search.** Vector results and FTS5 results are merged by reciprocal rank fusion, grouped by conversation. An exact-phrase match is a third list, so a pasted error message ranks first. `score` stays the vector similarity and is `null` for a keyword-only hit, which is a breaking change. FTS5's default tokenizer does not split Chinese or Japanese into words, so those rely on the vector side.

**Import, per conversation**

1. Same hash and `ready`: write nothing.
2. Otherwise one `db.batch()`, which is a transaction, replaces the rows, clears `ready` and lists the vector IDs that no longer exist.
3. Embed and upsert only chunks whose text changed.
4. Delete the stale vectors, then set `ready`.

A crash at any point leaves `ready` unset, so a retry repeats steps 2 to 4 with the same IDs. Search reads text from D1 and drops hits whose chunk is gone.

An older export does not overwrite a newer conversation: when the stored `update_time` is later, the conversation is skipped and reported.

**Large files.** A consumer run gets 15 minutes, and 30 seconds of CPU unless configured. The checkpoint becomes a byte offset, so a run resumes with an R2 range read, and a long import continues in a new queue message. `limits.cpu_ms` goes to its maximum of 5 minutes.

**Upgrade.** The Worker never deletes uploads from R2, so an admin-only, resumable endpoint queues every stored file for import again, oldest first. The page shows progress, because search covers only what has been re-imported. Conversations whose file is gone are listed. Old conversation vectors and KV records are removed by a separate step, run when the user is satisfied.

## Pull requests

1. **6a** schema, chunking, import and re-import
2. **6b** hybrid search and links to messages
3. **6c** reindex and cleanup

They must be released together: after 6a, new imports are not in the old search.

## Checked, and not checked

- FTS5 on local SQLite, 5,000 filler rows and one error message: the message came first as a phrase and as separate words.
- Not checked: bge-m3's dimensions, search quality of either model, how D1 bills the FTS5 index's own rows, and a large import on the free plan, whose CPU limit is 10 ms per request.

## Decisions needed

1. May I run the model comparison on your Cloudflare account? It makes a few hundred embedding calls and creates nothing.
2. Is a separate index for conversations fine?
3. Is it right that an older export never overwrites a newer conversation?
