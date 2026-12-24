-- Deleting conversations, uploads, or everything.

-- Conversations that were deleted one by one. They stay deleted when an export contains
-- them again. The key is part of a SHA-256 hash of the ID. Nothing else about them is kept.
CREATE TABLE deleted_conversations (
    key TEXT PRIMARY KEY
) WITHOUT ROWID;

-- Conversations that were deleted with an upload, or by themselves and then allowed again.
-- A file that contains them brings them back, but their record from before v0.5 does not: it is deleted too.
CREATE TABLE deleted_with_upload (
    key TEXT PRIMARY KEY
) WITHOUT ROWID;

-- Their row in `conversations` is gone, so nothing shows them any more. Their messages,
-- chunks and vectors still have to be deleted, unless they were imported again since.
CREATE TABLE conversations_to_sweep (
    key TEXT PRIMARY KEY
) WITHOUT ROWID;

-- IDs of conversations whose record from before v0.5 still has to be deleted from KV.
CREATE TABLE old_records_to_delete (
    id TEXT PRIMARY KEY
) WITHOUT ROWID;

-- Finished ones stay, because they say which files must not be imported any more.
CREATE TABLE deletion_jobs (
    target TEXT PRIMARY KEY,         -- an upload ID, or 'everything'
    requested_at REAL NOT NULL,      -- seconds since 1970
    phase TEXT NOT NULL CHECK (phase IN ('files', 'uploads', 'records', 'markers', 'finished')),
    cursor TEXT                      -- next page in this phase
) WITHOUT ROWID;

-- One row: how the work goes.
CREATE TABLE deletion_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    starts INTEGER NOT NULL DEFAULT 0, -- of the current piece of work, since the last one was done
    problem TEXT,
    updated_at TEXT,
    retry TEXT                         -- the newest message that tries again after a failure; older ones do not count
);
INSERT INTO deletion_state (id) VALUES (1);

-- Uploads that a reindex imported completely, also after their file is gone from R2.
CREATE TABLE imported_uploads (
    upload_id TEXT PRIMARY KEY
) WITHOUT ROWID;
INSERT INTO imported_uploads SELECT DISTINCT upload_id FROM reindex_files WHERE status = 'imported';

-- Without this, FTS5 only marks deleted words as deleted, and they stay in its tables until
-- a later merge (https://sqlite.org/fts5.html#the_secure_delete_configuration_option).
INSERT INTO messages_fts(messages_fts, rank) VALUES ('secure-delete', 1);
