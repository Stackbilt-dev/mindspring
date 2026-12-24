# Notebooks (experimental)

A notebook is a set of sources that is searched and chatted with on its own. It is an experiment beside the conversation history: it works, but gets no new features for now, there are no pages for it in the web interface, and it can change.

Sources can be `markdown`, `txt` or `chat_export`. [AGENT_API_GUIDE.md](AGENT_API_GUIDE.md) goes through the endpoints step by step.

A workspace ID only groups notebooks. Any `read` key can read every workspace.

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `POST` | `/api/v2/workspaces/:workspaceId/search` | `read` | Search all notebooks of a workspace |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks` | `ingest` | Create notebook |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks` | `read` | List notebooks |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId` | `read` | Get notebook |
| `PATCH` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId` | `ingest` | Update notebook metadata/instructions |
| `DELETE` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId` | `admin` | Soft-delete notebook |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/sources` | `ingest` | Register source from uploaded file |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/sources` | `read` | List notebook sources |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/sources/:sourceId` | `read` | Get source detail |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/jobs/:jobId` | `read` | Poll ingestion job status |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/search` | `read` | Notebook-scoped semantic search |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/chat` | `read` | Notebook-scoped chat with citations |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/chunks` | `read` | Chunk diagnostics |
| `POST` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/artifacts` | `ingest` | Create artifact (`briefing_doc`, `faq_glossary`, `implementation_plan`, `world_bible`) |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/artifacts` | `read` | List artifacts |
| `GET` | `/api/v2/workspaces/:workspaceId/notebooks/:notebookId/artifacts/:artifactId` | `read` | Get artifact detail (includes `stale`) |
