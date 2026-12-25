# Conversation storage, chunking and re-import

**Status: approved on 2026-12-21, and the order of the upgrade on 2026-12-22. The three pull requests listed below build it.** Limits and prices were read on developers.cloudflare.com on 2026-12-21.

## Problem

- Each conversation is one vector from a model that accepts 512 tokens, so most of a long conversation cannot be found.
- Importing a newer export changes nothing for conversations that are already stored.
- Each conversation costs three KV writes. The free plan allows 1,000 a day.

## Design

**Storage (D1).** KV keeps API keys, upload progress, telemetry, the text of notebook chunks and the records of conversations from before this change.

| Table | Holds |
|---|---|
| `conversations` | ID, title, source, times, content hash, the upload it came from and when that was made, `ready` flag. Without an ID in the export, the ID is derived from the content, so a retry finds the same one. When such a conversation grows, it becomes a second conversation |
| `messages` | position, role, time, text. Very long texts are split to stay under D1's 2 MB row limit |
| `messages_fts` | FTS5 index over `messages`, storing no second copy of the text |
| `conversation_chunks` | first and last message position, hash of the text, date and source, and whether the vector for them is stored. Notebooks already use the name `chunks` |
| `stale_vectors` | vector IDs still to be deleted |

**A cost of FTS5.** D1 cannot make an export that can be imported again of a database that has virtual tables, so plain `wrangler d1 export` stops working, notebooks included. With `--compatibility=sqlite3_cli_only` it makes one for other SQLite programs, with all text. Tried on 2026-12-24 with 3 conversations. Cloudflare's workaround is to drop the virtual table, export and recreate it. Afterwards, run the FTS5 `rebuild` command, or keyword search does not find older messages. The triggers on `messages` stay when the table is dropped, so do not drop or recreate them. Imports fail while the table is gone.

**Chunks.** One chunk is one exchange: a user message and the replies to it. An exchange over about 1,500 characters is split, with overlap. A result links to `conversation + message position`. Vector IDs are `<32 hex characters>:<n>`, well under the 64-byte limit.

**A separate vector index for conversations.** Notebooks stay in the current index with their current model, so they need no re-embedding. It also ends the compromise in #15 where notebook chunks can crowd out conversations. One long conversation can still fill the 100 matches Vectorize returns at most. The response then says `incomplete: true`, as in #15, and keyword search is not affected.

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

**Import.** Conversations are handled 100 at a time, and the rows of all 100 go into one `db.batch()`. A batch ends early at 8 MB of the file, because D1 allows 30 seconds for the whole `db.batch()` call. A run handles up to 10 batches. D1 allows 1,000 queries per run on the paid plan and 50 on the free one, and a `db.batch()` counts as one. A batch with changes needs about seven calls, so on the free plan a run can hit the limit. The retry gets through, because finished batches need only one. What happens to each conversation, with the writes of a whole batch grouped together:

1. Same hash and `ready`: write one row, with two things. If this upload is newer, it becomes the one that the conversation belongs to, so that deleting an older export keeps it ([rules](deletion.md)). If its update time is later, or the same and it was uploaded later, that file's update time and upload time are stored, so that an older export cannot replace it. The two times always come from the same file: a mixed pair could beat a version that is really newer. Importing one file twice, or all files again, writes nothing the second time, unless a file that was uploaded later has an earlier update time. Then the owner is written again each time, with the same result.
2. Otherwise the `db.batch()`, which is a transaction, replaces the rows and clears `ready`. Chunks with new text, or another date or source, are marked as not embedded. Vector IDs that no longer exist are listed as stale, and IDs in use again are taken off that list.
3. Embed and upsert every chunk that is not marked as embedded.
4. Delete the stale vectors. Then one transaction marks the chunks as embedded, clears the stale list and sets `ready`.

A crash at any point leaves `ready` unset, so a retry finishes the work with the same IDs. The marks are stored with the rows, so a retry knows which vectors are missing. When the queue's three retries run out, the conversation stays not `ready` until it is imported again. Search reads text from D1 and drops hits whose chunk is gone.

An older export does not overwrite a newer conversation. Versions are compared by update time, then by when the file was uploaded:

- The update time is the export's own. Without one it is the time of the newest message or the creation time, whichever is later. Without any time it is "unknown", which is older than any known time.
- With equal times, the later upload wins. This covers exports that only carry a creation time. It also means that uploading an older file later replaces the newer version, if both have the same update time. Nothing in the files tells them apart.
- The older version is skipped and reported as `older_version`.

Queues does not guarantee order and runs consumers in parallel by default, so two exports could pass this check together. The consumer therefore runs one at a time (`max_concurrency = 1`). Notebook jobs share the queue, so they wait for conversation imports too.

One case depends on the order. Only one upload time is stored, and it can be from another file than the one that the conversation belongs to, when the older upload has the later update time. If exports with the same content then also arrive out of order, the conversation can belong to one that is not the newest.

**Large files.** A consumer run gets 15 minutes, and 30 seconds of CPU unless configured. A run stops after 10 batches and queues a message with the byte offset where the next one starts reading and the file's root type, and the counts of what was skipped. The CPU limit stays at its default: parsing 100 MB took about 0.9 seconds of CPU in Node.

**Before deploying.** D1 is optional today and becomes required. The new vector index with its metadata indexes, and the migrations, have to exist before the new version is deployed.

**Upgrade.** The Worker never deletes uploads from R2. An admin-only endpoint imports every stored upload again, **one file at a time, oldest upload first**. Nothing imports by itself after deploying: the user starts it.

- It lists the files in R2 into a D1 table with their upload time. One queue message works through the table, and sends the next message only when its own part is done. So new uploads and notebook jobs get their turn in between, and the free plan's 24-hour message lifetime is not a problem. Each message carries the name of its start and a step number, and one that is delivered twice or belongs to an earlier start does nothing.
- When all files are done, it lists R2 again and continues with files uploaded in the meantime. Such a file has been imported once already, so importing it again stores none of its conversations again.
- The upload time is the one R2 stores with the file, for normal imports too. So the order of the list and the comparison of versions use the same clock.
- The table holds each file's state and where to continue in it. A crash repeats at most one batch run. Starting again while it is unfinished continues, and starting again when it has finished goes through all files again, which writes at most which file they belong to for conversations that did not change.
- A file that fails three times, with a wait of 30 seconds and then 10 minutes, is marked `failed` with the reason, and the next one starts. Attempts are counted in the table before the work begins, because a run that is stopped for its memory or CPU use cannot report anything. The queue delivers a message only four times, and its message would be lost if the same file or record stopped every one of them. So the delivery after such a stop does no work. It sends a new message with a delay of five minutes, and the count in the table decides what is left out.
- When the daily Workers AI allowance is used up, the upgrade sends itself a message with a delay of one hour, and marks nothing as failed. Any other failure, for example when R2 cannot list the files, is tried again every five minutes. The status says that it waits. An admin also sees the error itself, which can contain a file name. Only when D1 itself fails for longer, for example at its daily write limit on the free plan, does the upgrade stop. After two hours without a sign of life the status says so. Starting it again continues where it was.
- Files also used by a notebook are included. A file without conversations, such as notebook text, is noted and is not a failure.
- The page shows progress, because search covers only what has been imported again.

**Conversations whose file is gone.** For these the KV record `conv:<id>` is the only full copy. After the files, the upgrade goes through those records. It skips notebook chunks and conversations that D1 has. It goes through them in pages, because a Worker run may make 1,000 KV calls. A page that fails twice is copied record by record, four in one run because of the free plan's 50 D1 queries. A record that then fails three times is listed as `failed`, and tried again when the import is started again. It is taken off the list when the upgrade reads its page and finds the conversation stored.

It also skips records from an upload that was imported completely, meaning that every item in the file could be read and recognized. A file in which nothing could be read is `failed`, unless a notebook uses it as anything other than a chat export: text can start with `[` too. Those conversations are in D1, under a new ID if the export had none, because the old version made up a random one. The exception is a conversation in which nothing is left to show: only hidden messages, empty prompts, reasoning or tool output. The old version stored those. They are dropped on purpose, and counted as `no_messages`. A ChatGPT conversation whose current branch is empty is not one of them: then the newest branch on which something is said is imported.

Each record that is left becomes one conversation with one plain-text message, because the old record has no message structure. It gets update time and upload time 0. **So it never replaces an imported conversation, and any file imported later replaces it.** When a page of records fails twice, its records are copied one by one, and one that fails is listed with the reason. The times in the old records are not used for this: the previous version stored the import time for Claude conversations. If a file was imported only in part, a conversation without an ID can appear twice.

**Cleanup.** A separate step, run when the user is satisfied, removes the old vectors of conversations that are `ready` in D1 or came from an upload that was imported completely. It refuses to run before the upgrade has finished. **It does not delete the old KV records.** They may hold a version that no stored file has, and their dates cannot settle which is newer. They go when the user deletes a conversation, its upload or everything. See [deletion.md](deletion.md). Notebook chunks share the `conv:` prefix and the old index, and are left alone.

## Pull requests

1. **6a** schema, chunking, import and re-import
2. **6b** hybrid search and links to messages. Every reader moves to D1: search, chat, browse, the conversation page, similar, stats and health
3. **6c** the upgrade, copying old records, and cleanup

They must be released together: after 6a, new imports are not in the old search. A conversation that is not `ready` is found by keyword at once. It is found by meaning only through chunks whose vector is stored for their current text.

## Checked, and not checked

- FTS5 on local SQLite, 5,000 filler rows and one error message: the message came first as a phrase and as separate words.
- The rule for equal update times: all six orders of three exports, simulated. Five end with the right version, and importing by upload time is one of them.
- On a separate Cloudflare deployment with made-up conversations, on 2026-12-24: an upload of 4,000 conversations (11.4 MB) was imported in 330 seconds. After an upgrade from v0.4, the reindex imported 260 conversations from 3 files and copied 5 whose file was gone, in 34 seconds.
- Not checked: a real export, search quality on real conversations, how D1 bills the FTS5 index's own rows, and a large import on the free plan. Its limits include 10 ms of CPU per request and, for D1, 100,000 rows written a day, 500 MB per database and 50 queries per run. Indexes add written rows.

## Decisions

On 2026-12-22 the maintainer approved importing old files one at a time, oldest first. On 2026-12-21 the maintainer approved a separate index for conversations, embeddinggemma-2 at 512 dimensions, and never replacing a newer conversation with an older export.
