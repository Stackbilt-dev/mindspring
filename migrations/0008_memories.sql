-- What agents save. See docs/design/agent-memory.md.
-- A row never changes its text: a new version is a new row, and the old one is retired.
CREATE TABLE memories (
    rowid INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,          -- 32 hex characters, random
    namespace TEXT NOT NULL,
    key TEXT,                         -- a stable name chosen by the writer, or none
    kind TEXT NOT NULL CHECK (kind IN ('fact', 'log', 'document')),
    title TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    text_hash TEXT NOT NULL,          -- SHA-256 of kind, title and text
    origin TEXT,                      -- what the writer says it is from. Not checked
    written_by TEXT NOT NULL,         -- name of the API key. Set by the server
    written_by_key TEXT NOT NULL,     -- which key that was, because a name can be used again: start of its SHA-256
    via TEXT NOT NULL CHECK (via IN ('mcp', 'api', 'cron')),
    written_at REAL NOT NULL,         -- seconds since 1970
    retired_at REAL,                  -- set: hidden from search and lists
    retired_why TEXT CHECK (retired_why IN ('replaced', 'deleted', 'undone')),
    retired_by TEXT,                  -- name of the API key that replaced or deleted it
    retired_by_key TEXT,
    replaced_by TEXT,                 -- id of the next version
    restored_at REAL,                 -- when an admin last brought it back
    CHECK ((retired_at IS NULL) = (retired_why IS NULL) AND (retired_at IS NULL) = (retired_by IS NULL)
        AND (retired_at IS NULL) = (retired_by_key IS NULL) AND (retired_at IS NOT NULL OR replaced_by IS NULL))
);

-- At most one active entry for a key, and for the same text without a key.
CREATE UNIQUE INDEX idx_memories_key ON memories(namespace, key) WHERE key IS NOT NULL AND retired_at IS NULL;
CREATE UNIQUE INDEX idx_memories_same_text ON memories(namespace, text_hash) WHERE key IS NULL AND retired_at IS NULL;

-- Lists are newest first, and an agent asks for what is new since a time.
CREATE INDEX idx_memories_newest ON memories(written_at) WHERE retired_at IS NULL;
CREATE INDEX idx_memories_newest_in ON memories(namespace, written_at) WHERE retired_at IS NULL;
CREATE INDEX idx_memories_newest_by ON memories(written_by, written_at) WHERE retired_at IS NULL;
CREATE INDEX idx_memories_past ON memories(written_at) WHERE retired_at IS NOT NULL;
CREATE INDEX idx_memories_past_in ON memories(namespace, written_at) WHERE retired_at IS NOT NULL;
CREATE INDEX idx_memories_versions ON memories(namespace, key) WHERE retired_at IS NOT NULL;
CREATE INDEX idx_memories_past_text ON memories(namespace, text_hash) WHERE key IS NULL AND retired_at IS NOT NULL;
CREATE INDEX idx_memories_writer_key ON memories(written_by_key);
CREATE INDEX idx_memories_retired_by ON memories(retired_by_key) WHERE retired_at IS NOT NULL;
CREATE INDEX idx_memories_retired ON memories(retired_at) WHERE retired_at IS NOT NULL;

-- The index reads from this, so that rebuilding it does not bring retired text back.
CREATE VIEW active_memories AS SELECT rowid, title, text FROM memories WHERE retired_at IS NULL;
CREATE VIRTUAL TABLE memories_fts USING fts5(
    title, text, content='active_memories', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
-- Deleted text leaves the index file too, not only the results.
INSERT INTO memories_fts(memories_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories WHEN new.retired_at IS NULL BEGIN
    INSERT INTO memories_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
END;
CREATE TRIGGER memories_fts_retire AFTER UPDATE OF retired_at ON memories
WHEN old.retired_at IS NULL AND new.retired_at IS NOT NULL BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
END;
CREATE TRIGGER memories_fts_restore AFTER UPDATE OF retired_at ON memories
WHEN old.retired_at IS NOT NULL AND new.retired_at IS NULL BEGIN
    INSERT INTO memories_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
END;
CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories WHEN old.retired_at IS NULL BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
END;
CREATE TRIGGER memories_text_is_fixed BEFORE UPDATE OF title, text ON memories BEGIN
    SELECT RAISE(ABORT, 'the text of a memory never changes: write a new row');
END;
