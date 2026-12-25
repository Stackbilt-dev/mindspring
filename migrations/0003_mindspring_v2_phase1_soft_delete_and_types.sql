-- Extend notebook types and add soft-delete columns.

PRAGMA foreign_keys=OFF;

-- First, so that a database that has this already stops here, with nothing changed.
ALTER TABLE sources ADD COLUMN deleted_at TEXT;

-- D1 ignores the PRAGMA above, so DROP TABLE notebooks also deletes everything that belongs to
-- a notebook. Stop if there is anything. The name of the constraint is the error message.
CREATE TABLE stop_if_not_empty (
    n INTEGER CONSTRAINT "notebook content would be lost, see docs/UPGRADING.md" CHECK (n = 0)
);
INSERT INTO stop_if_not_empty
SELECT (SELECT COUNT(*) FROM sources) + (SELECT COUNT(*) FROM chat_sessions) + (SELECT COUNT(*) FROM artifacts);
DROP TABLE stop_if_not_empty;

CREATE TABLE IF NOT EXISTS notebooks_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK(length(title) > 0),
    description TEXT,
    type TEXT NOT NULL CHECK(type IN ('conversation_archive','dev_docs', 'style_guide', 'narrative_bible', 'workflow_ops', 'personal_archive', 'research')),
    instructions TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
);

INSERT INTO notebooks_new (id, workspace_id, title, description, type, instructions, created_at, updated_at, deleted_at)
SELECT id, workspace_id, title, description, type, instructions, created_at, updated_at, NULL
FROM notebooks;

DROP TABLE notebooks;
ALTER TABLE notebooks_new RENAME TO notebooks;

CREATE INDEX IF NOT EXISTS idx_notebooks_workspace ON notebooks(workspace_id);
CREATE INDEX IF NOT EXISTS idx_notebooks_workspace_active ON notebooks(workspace_id, deleted_at);

CREATE INDEX IF NOT EXISTS idx_sources_notebook_active ON sources(notebook_id, deleted_at);

PRAGMA foreign_keys=ON;
