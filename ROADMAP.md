# Roadmap

MindSpring is a memory for you and your AI agents: everything you ever discussed with an AI, and what your agents save, searchable from any client.

## v0.5, finished but not released

- Conversations stored as messages, with one vector per exchange
- Search by meaning and by keyword, with links to the message
- Imports that can be repeated, and that say what they left out
- Deleting a conversation, an upload or everything
- One-command install, and uploading the export .zip

## v0.6, next

- A memory that agents write with one call, and find again at once: the REST API for saving and listing is built, so is undoing what some keys did, and search is not ([design note](docs/design/agent-memory.md))
- A remote MCP server, so that AI clients can search all of it and save to it themselves

## Later

- Signing in with OAuth, which ChatGPT needs for MCP
- A "Deploy to Cloudflare" button

## Not planned for now

- New features for [notebooks](docs/NOTEBOOKS.md). They are experimental and keep working.
