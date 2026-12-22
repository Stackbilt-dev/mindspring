-- Importing the stored uploads again, one file at a time, oldest first.

-- One row: where the work is.
CREATE TABLE reindex (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    run TEXT NOT NULL,               -- queue messages of an earlier start are ignored
    step INTEGER NOT NULL,           -- queue messages for an earlier step are ignored
    phase TEXT NOT NULL CHECK (phase IN ('listing', 'files', 'records', 'finished')),
    cursor TEXT,                     -- next page while listing files or reading old records
    starts INTEGER NOT NULL DEFAULT 0, -- of this page of old records, since the last one was done
    problem TEXT,                    -- why it is waiting, until it makes progress again
    last_error TEXT,                 -- the error behind it, which can contain a file name
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Also holds old KV records that could not be copied, under their KV key.
CREATE TABLE reindex_files (
    r2_key TEXT PRIMARY KEY,
    upload_id TEXT NOT NULL,
    uploaded_at REAL NOT NULL,       -- seconds since 1970, from R2
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'imported', 'partial', 'no_conversations', 'failed')),
    checkpoint TEXT,                 -- where to continue in the file
    starts INTEGER NOT NULL DEFAULT 0, -- since it last made progress
    indexed INTEGER NOT NULL DEFAULT 0,
    error TEXT
) WITHOUT ROWID;
CREATE INDEX idx_reindex_files_next ON reindex_files(status, uploaded_at, r2_key);
CREATE INDEX idx_reindex_files_upload ON reindex_files(upload_id);
