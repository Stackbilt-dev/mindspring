# Changelog

Notable changes to MindSpring. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed

- Chat works again. It used a model that Cloudflare retired on 2026-11-20.
- When the chat model fails or returns nothing, `/api/chat` returns 502 with the reason, a `code` and the search results, and the chat page shows both. Notebook chat adds an `error` field and gives the real reason instead of "temporarily unavailable".
- The chat page sends earlier answers with a follow-up question. It had been sending only the questions.
- CI now runs. GitHub had rejected `ci.yml` since it was added, because a job-level `if` used the `secrets` context, so type-check and tests had not been running on pushes or pull requests.
- The live v2 smoke test runs only on pushes to `main`. It skips when no credentials are configured and fails when only one of the two is set.

### Changed

- The chat model is set by the new `CHAT_MODEL` variable. The default is `@cf/google/gemma-4-26b-a4b-it`.
- CI uses Node 24 and also checks that the Worker bundles (`wrangler deploy --dry-run`). Wrangler now needs Node 22.19 or later.
- Upgraded the Charter development tool from 0.12.1 to 3.0.3. `CLAUDE.md` and `AGENTS.md` are now compiled from `.ai/`, and CI fails when they are stale, a file is over its line limit, or a scanned file has a one-line empty `catch` or a Node built-in import.
- Governance commit trailers are optional.

### Security

- Updated Hono, Wrangler and Vitest within their existing version ranges to clear the advisories `npm audit` reported for them.
