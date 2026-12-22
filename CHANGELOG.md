# Changelog

Notable changes to MindSpring. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed

- CI runs again. GitHub rejected `ci.yml` because a job-level `if` used the `secrets` context, so type-check and tests had not been running on pushes or pull requests.
- The live v2 smoke test runs only on pushes to `main`. It skips when no credentials are configured and fails when only one of the two is set.

### Changed

- CI uses Node 24 and also checks that the Worker bundles (`wrangler deploy --dry-run`). Wrangler now needs Node 22.19 or later.

### Security

- Updated Hono and the development toolchain within their existing version ranges to clear known advisories.
