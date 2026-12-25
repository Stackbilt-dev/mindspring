# Deleting conversations and uploads

**Status: the rules were approved on 2026-12-22, and those for uploads and for importing deleted conversations again on 2026-12-23.** Limits were read on developers.cloudflare.com on 2026-12-22. On 2026-12-24 the migrations ran on an empty, temporary D1 database at Cloudflare, and the FTS5 setting below worked there: a deleted word was gone from the index, and with the setting off it stayed. On the same day, a separate test deployment with made-up conversations ran all three deletions, allowing a deleted conversation again, deleting an old upload while a newer one was imported, and a reindex right after deleting an upload with 4,000 conversations. After "everything", the conversation tables in D1, the files in R2 and the conversation index in Vectorize were empty, and a rare word that was in the keyword index before was gone from it. A deployment that was upgraded from v0.4 also had records from before v0.5. Deleting one conversation removed all of its records, and "everything" removed those of all others and kept the text of a notebook. Nothing else about deleting was tried on a real account, for example deleting an upload with such records, failures, unfinished uploads or the free plan.

## Rules

- **One conversation** (`DELETE /api/conversations/:id`): its text, keyword index, vectors and old records go. The uploaded file stays, and the reply names it, because it still contains the text.
- **One upload** (`DELETE /api/uploads/:id`): the file goes, and every conversation last imported from it. Any other file that has them brings them back when it is imported.
- **A conversation that was deleted by itself stays deleted.** An import that finds one again skips it and counts it as `deleted`. For this, MindSpring keeps 32 hex characters of a SHA-256 hash of its ID, and nothing else about it.
- **Everything** (`POST /api/admin/delete-everything`): all conversations and uploads go, and the list of deleted conversations too, so they can be imported again. Notebooks stay, with the files they use and their searchable copies.
- All three need an `admin` key. There is no undo: only an import can bring something back.
- **To import a conversation that was deleted by itself again** (`POST /api/admin/deletions/forget`), it is taken off that list first, alone or with all others. Taking all of them off also lets in private ones, and the reply says so. Their hashes move to `deleted_with_upload`, so that only a file can bring them back, and not a record from before v0.5.

"Last imported from" means the upload that was uploaded last, of those that contain the stored version and were imported. A later export with the same content is counted as `unchanged` and takes the conversation over. So:

- Deleting an old export keeps the conversations that a newer upload has in the stored version. If the upload that came later has an older version, for example because the exports were uploaded in the wrong order, the later version goes with its file, and a reindex brings back the older one. If the newer upload is still being imported, its conversations are there when it is done. If its import failed, it has to be uploaded again.
- Deleting the newest full export hides nearly everything, although older exports have most of it too. `POST /api/admin/reindex` imports their versions again.

Before 2026-12-23, conversations deleted with an upload stayed deleted, and unchanged ones stayed with the first upload that had them. So deleting an old export, or deleting it too early, lost conversations that a newer one had, and uploading that again did not help. The maintainer approved both changes.

The price: a private conversation that is deleted only with its upload comes back when another file has it. To keep it out, it has to be deleted by itself, **before** the upload, because afterwards MindSpring no longer knows it.

## How it works

1. The request deletes the row in `conversations` in one D1 transaction. Search, chat, browse and the conversation page show nothing without it, so the conversation is hidden when the reply arrives.
2. The transaction also lists what is left in `conversations_to_sweep` and `old_records_to_delete`. The queue consumer then deletes messages, keyword index, chunks, vectors and records from before v0.5 in small steps.
3. For an upload or everything, a row in `deletion_jobs` says how far the consumer is with files, upload records and records from before v0.5.

The consumer runs one message at a time, so it never overlaps with an import. The request does overlap. So the transaction that stores conversations also checks for deletions. If the upload was deleted meanwhile, it changes nothing and the import ends, so versions from older uploads stay. If another upload was deleted from which this one was just taking over conversations, it stores them itself. Nothing shows again just because the rest takes long.

**The words in the keyword index.** By default FTS5 only marks deleted words, and they stay readable in its tables until a later merge. The migration turns on its [`secure-delete`](https://sqlite.org/fts5.html#the_secure_delete_configuration_option) setting, which removes them at once. It also applies when a newer version replaces a conversation. It does not clean up what was deleted before migration 0007, which matters only for a database that ran an unreleased version of v0.5.

**Failures.** Every step can be repeated. After a failure the consumer waits five minutes and goes on with fewer items at a time. Only the newest retry counts, so sending a request again during a failure costs one more try, not one more every five minutes. `GET /api/admin/deletions` shows what is left and the last problem. If the request itself fails, or nothing moves any more, send it again.

**An upload cannot be deleted before the upgrade to v0.5 has finished, or while a later reindex is running** (409). Until then it is not known which file a conversation was last imported from. Deleting one conversation or everything always works.

**Records from before v0.5** never bring back a conversation that was deleted, also not one that was deleted with an upload. They are deleted too, but KV can show them for a while. So the hash of those conversations is kept as well, in `deleted_with_upload`, which imports of files do not look at.

**Files kept for a notebook.** After "everything", files uploaded before that moment are never imported as conversations again.

## What deleting does not reach

- D1 keeps its history: Time Travel can restore the database to any minute of the last 7 days on the free plan and 30 days on the paid one.
- Memories that agents saved stay, also when everything is deleted. An admin key [deletes them](../API.md#memories) one version at a time.
- Notebooks keep their own copy of the text, including notebooks that were deleted, because deleting a notebook only hides it. Versions before v0.5 also stored the start of that text in KV (`convmeta:…`), which only deleting everything removes.
- Vectorize removes vectors some time after it is told to. In a test the last ones were gone about a minute and a half after the deletion was `finished`, and that is not a maximum. Search does not show them, because it leaves out what is not in D1. Other locations can see deleted KV values for a minute or more.
- Deleting one conversation leaves the uploaded files that contain it, by design. Deleting those uploads removes them. So does deleting everything, except for files that a notebook uses.
- Request logs keep the path, which contains the ID, for 7 days. Cloudflare's own logs of requests were on by default before v0.5, and are kept for up to 7 days.
- The status of another upload can list the ID of a conversation it skipped.
- A large upload that was started and never completed. R2 removes its parts after 7 days by default. One that is still being sent when its upload or everything is deleted has to be started again.
- An export without conversation IDs: MindSpring derives the ID from the content, so the conversation comes back when it has changed. Its record from before v0.5 has a made-up ID and stays, until its upload or everything is deleted.
- Copies outside MindSpring, such as the export on your computer.

On the free plan KV allows 1,000 deletes a day. Each conversation from before v0.5 needs three, and deleting any other one by itself two, so deleting many of them takes several days there. The consumer keeps trying.
