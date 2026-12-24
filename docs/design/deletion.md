# Deleting conversations and uploads

**Status: the rules were approved on 2026-12-22, and importing deleted conversations again on 2026-12-23.** Limits were read on developers.cloudflare.com on 2026-12-22. Nothing here has run on a real Cloudflare account, including whether D1 there accepts the FTS5 setting below.

## Rules

- **One conversation** (`DELETE /api/conversations/:id`): its text, keyword index, vectors and old records go. The uploaded file stays, and the reply names it, because it still contains the text.
- **One upload** (`DELETE /api/uploads/:id`): the file goes, and every conversation last imported from it, even if an older upload has it too.
- **Deleted conversations stay deleted.** An import that finds one again skips it and counts it as `deleted`. For this, MindSpring keeps 32 hex characters of a SHA-256 hash of its ID, and nothing else about it.
- **Everything** (`POST /api/admin/delete-everything`): all conversations and uploads go, and the list of deleted conversations too, so they can be imported again. Notebooks stay, with the files they use and their searchable copies.
- All three need an `admin` key. Deleting is final: only an export that you still have can bring a conversation back.
- **To import a deleted conversation again** (`POST /api/admin/deletions/forget`), it is taken off that list first, alone or with all others. While an upload is being deleted this is refused (409), because that still adds to the list. Taking all of them off also lets in those that were deleted on purpose, and the reply says so.

"Last imported from" means the newest upload that contains the stored version. A later export with the same content is counted as `unchanged` and takes the conversation over. The maintainer approved that on 2026-12-23: before, deleting the first of several exports deleted most of the history, although a newer one had it too. So:

- Deleting an old export deletes only conversations that no newer upload has in this version or a newer one.
- Deleting the newest full export deletes nearly everything, although older exports have most of it too.

## How it works

1. The request deletes the row in `conversations` in one D1 transaction. Search, chat, browse and the conversation page show nothing without it, so the conversation is hidden when the reply arrives.
2. The transaction also lists what is left in `conversations_to_sweep` and `old_records_to_delete`. The queue consumer then deletes messages, keyword index, chunks, vectors and records from before v0.5 in small steps.
3. For an upload or everything, a row in `deletion_jobs` says how far the consumer is with files, upload records and records from before v0.5.

The consumer runs one message at a time, so it never overlaps with an import. The request does overlap. So the transaction that stores conversations also checks for deletions. If the upload was deleted meanwhile, it changes nothing and the import ends, so versions from older uploads stay. What was deleted never shows again, however long the rest takes.

**The words in the keyword index.** By default FTS5 only marks deleted words, and they stay readable in its tables until a later merge. The migration turns on its [`secure-delete`](https://sqlite.org/fts5.html#the_secure_delete_configuration_option) setting, which removes them at once. It also applies when a newer version replaces a conversation. It does not clean up what was deleted before migration 0007, which matters only for a database that ran an unreleased version of v0.5.

**Failures.** Every step can be repeated. After a failure the consumer waits five minutes and goes on with fewer items at a time. Only the newest retry counts, so sending a request again during a failure costs one more try, not one more every five minutes. `GET /api/admin/deletions` shows what is left and the last problem. If the request itself fails, or nothing moves any more, send it again.

**An upload cannot be deleted before the upgrade to v0.5 has finished** (409). Until then it is not known which file a conversation was last imported from. Deleting one conversation or everything always works.

**Files kept for a notebook.** After "everything", files uploaded before that moment are never imported as conversations again.

## What deleting does not reach

- D1 keeps its history: Time Travel can restore the database to any minute of the last 7 days on the free plan and 30 days on the paid one.
- Notebooks keep their own copy of the text, including notebooks that were deleted, because deleting a notebook only hides it.
- Vectorize removes vectors some seconds after it is told to, and other locations can see deleted KV values for a minute or more.
- Deleting one conversation leaves the uploaded files that contain it, by design. Deleting those uploads, or everything, removes them.
- Request logs keep the path, which contains the ID, for 7 days. Cloudflare's own logs of requests were on by default before v0.5, and are kept for up to 7 days.
- The status of another upload can list the ID of a conversation it skipped.
- A large upload that was started and never completed. R2 removes its parts after 7 days by default. One that is still being sent when its upload or everything is deleted has to be started again.
- An export without conversation IDs: MindSpring derives the ID from the content, so the conversation comes back when it has changed. Its record from before v0.5 has a made-up ID and stays, until its upload or everything is deleted.
- Copies outside MindSpring, such as the export on your computer.

On the free plan KV allows 1,000 deletes a day. Each conversation from before v0.5 needs two, so deleting many of them takes several days there. The consumer keeps trying.
