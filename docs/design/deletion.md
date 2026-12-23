# Deleting conversations and uploads

**Status: the rules were approved on 2026-12-22.** Limits were read on developers.cloudflare.com on 2026-12-22. Nothing here has run on a real Cloudflare account.

## Rules

- **One conversation** (`DELETE /api/conversations/:id`): its text, keyword index, vectors and old records go. The uploaded file stays, and the reply names it, because it still contains the text.
- **One upload** (`DELETE /api/uploads/:id`): the file goes, and every conversation last imported from it, even if another upload has it too.
- **Deleted conversations stay deleted.** An import that finds one again skips it and counts it as `deleted`. For this, MindSpring keeps 32 hex characters of a SHA-256 hash of its ID, and nothing else about it.
- **Everything** (`POST /api/admin/delete-everything`): all conversations and uploads go, and the list of deleted conversations too, so they can be imported again. Notebooks stay, with the files they use and their searchable copies.
- All three need an `admin` key. Deleting is final: there is no undo.

"Last imported from" means the upload whose version is stored. A later export with the same content is counted as `unchanged` and does not take over.

## How it works

1. The request deletes the row in `conversations` in one D1 transaction. Search, chat, browse and the conversation page show nothing without it, so the conversation is hidden when the reply arrives.
2. The transaction also lists its key in `conversations_to_sweep`. The queue consumer then deletes messages, keyword index, chunks and vectors in small steps.
3. For an upload or everything, a row in `deletion_jobs` says how far the consumer is with files, upload records and records from before v0.5.

The consumer runs one message at a time, so it never overlaps with an import. The request does overlap. So the transaction that stores a conversation removes it again if it is on the deleted list, and after the files are gone the consumer looks once more for conversations from them.

**Failures.** Every step can be repeated. After a failure the consumer waits five minutes and goes on with fewer items at a time. `GET /api/admin/deletions` shows what is left and the last problem. If the request itself fails, or nothing moves any more, send it again.

**An upload cannot be deleted before the upgrade to v0.5 has finished** (409). Until then it is not known which file a conversation was last imported from. Deleting one conversation or everything always works.

**Files kept for a notebook.** After "everything", files uploaded before that moment are never imported as conversations again.

## What deleting does not reach

- D1 keeps its history: Time Travel can restore the database to any minute of the last 7 days on the free plan and 30 days on the paid one.
- Notebooks keep their own copy of the text, including notebooks that were deleted, because deleting a notebook only hides it.
- Vectorize removes vectors some seconds after it is told to, and other locations can see deleted KV values for a minute or more.
- Request logs keep the path, which contains the ID, for 7 days.
- The status of another upload can list the ID of a conversation it skipped.
- A large upload that was started and never completed. R2 removes it after 7 days by default.
- An export without conversation IDs: MindSpring derives the ID from the content, so the conversation comes back when it has changed. Its record from before v0.5 has a made-up ID and stays, until its upload or everything is deleted.
- Copies outside MindSpring, such as the export on your computer.

On the free plan KV allows 1,000 deletes a day. Each conversation from before v0.5 needs two, so deleting many of them takes several days there. The consumer keeps trying.
