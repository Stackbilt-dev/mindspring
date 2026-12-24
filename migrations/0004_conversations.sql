-- Conversation history: messages, their keyword index, and the chunks that have a vector.

CREATE TABLE conversations (
    key TEXT PRIMARY KEY,            -- 32 hex characters derived from id
    id TEXT NOT NULL UNIQUE,         -- ID in the export
    title TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('gpt', 'claude')),
    create_time REAL NOT NULL,
    update_time REAL NOT NULL,       -- 0 when the export has no times
    content_hash TEXT NOT NULL,
    upload_id TEXT NOT NULL,
    uploaded_at REAL NOT NULL,       -- decides between versions with the same update_time
    ready INTEGER NOT NULL DEFAULT 0 -- 1 when every chunk has its vector and no stale vector is left
) WITHOUT ROWID;
CREATE INDEX idx_conversations_created ON conversations(create_time);

CREATE TABLE messages (
    rowid INTEGER PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    position INTEGER NOT NULL,       -- place in the conversation, from 0
    part INTEGER NOT NULL,           -- above 0 only when one message needs several rows
    id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    create_time REAL,
    UNIQUE (conversation_key, position, part)
);

CREATE VIRTUAL TABLE messages_fts USING fts5(
    text, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;

-- The vector ID of a chunk is conversation_key || ':' || n.
CREATE TABLE conversation_chunks (
    conversation_key TEXT NOT NULL,
    n INTEGER NOT NULL,
    first_position INTEGER NOT NULL,
    last_position INTEGER NOT NULL,
    preview TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    embedded INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_key, n)
) WITHOUT ROWID;

-- Vectors whose chunk is gone and that still have to be deleted from Vectorize.
CREATE TABLE stale_vectors (
    conversation_key TEXT NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (conversation_key, n)
) WITHOUT ROWID;
