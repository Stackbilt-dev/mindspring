# Changelog

Notable changes to MindSpring. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed

- CI now runs. GitHub had rejected `ci.yml` since it was added, because a job-level `if` used the `secrets` context, so type-check and tests had not been running on pushes or pull requests.
- The live v2 smoke test runs only on pushes to `main`. It skips when no credentials are configured and fails when only one of the two is set.

### Changed

- CI uses Node 24 and also checks that the Worker bundles (`wrangler deploy --dry-run`). Wrangler now needs Node 22.19 or later.
- Upgraded the Charter development tool from 0.12.1 to 3.0.3. `CLAUDE.md` and `AGENTS.md` are now compiled from `.ai/`, and CI fails when they are stale, a file is over its line limit, or a scanned file has a one-line empty `catch` or a common Node built-in import.
- **If you keep a personal `CLAUDE.md` or `AGENTS.md` in the repository root, move it to `CLAUDE.local.md` before you pull.** Both were gitignored and are now tracked, and Git overwrites ignored files without a warning.
- Governance commit trailers are optional.

### Security

- Updated Hono, Wrangler and Vitest within their existing version ranges to clear the advisories `npm audit` reported for them.
