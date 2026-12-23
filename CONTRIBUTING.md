# Contributing to MindSpring

Thanks for your interest in contributing. This document covers the conventions and workflow for the project.

## Development Setup

1. **Clone and install**:
   ```bash
   git clone https://github.com/Stackbilt-dev/mindspring.git
   cd mindspring
   npm install
   ```

2. **Configure**: Copy `.dev.vars.example` to `.dev.vars` and set an `ADMIN_KEY` of at least 32 characters.

3. **Run locally**. Workers AI and Vectorize have no local version, so search, chat and imports do not work there. The tests use stand-ins for them:
   ```bash
   npx wrangler d1 migrations apply DB --local
   npx wrangler dev --local
   ```

4. **Run checks**:
   ```bash
   npm run type-check   # TypeScript compilation
   npm test             # Vitest test suite
   npm run verify:adf   # Repo rules and compiled agent files
   ```

## Code Conventions

### Module Size Limit

Every source file must stay under **400 lines**. If a module is approaching this limit, decompose it into focused sub-modules. This is a hard constraint inherited from the broader Stackbilt architecture.

### Zero External Runtime Dependencies

The only runtime dependency is [Hono](https://hono.dev/). Everything else — JSON parsing, rate limiting, auth, telemetry — is implemented directly against Cloudflare Workers APIs. Do not add runtime dependencies without discussion.

Dev dependencies (TypeScript, Vitest, Wrangler, `@cloudflare/workers-types`) are fine.

### File Organization

```
src/
├── index.ts       — App entry point, middleware wiring, route registration
├── queue.ts       — Queue consumer (ingestion pipeline)
├── lib/           — Shared libraries (auth, telemetry, parsing, clients)
│   └── __tests__/ — Unit tests co-located with their modules
└── routes/        — Hono route handlers, one file per resource
frontend/
├── index.html     — App shell
├── styles.css     — Design system (CSS custom properties, no preprocessor)
├── app.js         — Vanilla JS SPA (no build step, no framework)
└── export-zip.js  — Finds the conversations in an export .zip
```

- **`lib/`** contains pure logic and middleware that doesn't depend on route structure.
- **`routes/`** contains Hono route handlers grouped by resource. Each file exports a `Hono` instance that gets mounted in `index.ts`.
- **`frontend/`** is served as static assets via Cloudflare Workers Static Assets. No build step — edit and deploy.
- **Tests** go in `lib/__tests__/` or `routes/__tests__/`, mirroring the source structure.

### Frontend Conventions

- **No frameworks, no build tools.** The frontend is vanilla HTML/CSS/JS.
- **CSS custom properties** defined in `:root` for theming. Follow the Cloud Architecture palette.
- **Fonts**: Syne (display), DM Sans (body), JetBrains Mono (data). Do not add additional font imports.
- **No npm dependencies** in the frontend. Everything is self-contained.

### TypeScript

- Strict mode is enabled. Do not use `// @ts-ignore` or `any` without a comment explaining why.
- All Cloudflare bindings are typed via the `Env` interface in `lib/types.ts`. If you add a new binding in `wrangler.toml`, add the corresponding type.
- Hono context variables (set by middleware, read by handlers) are typed via `AppVariables` in `lib/types.ts`.

### Error Handling

- **Routes**: Return structured JSON errors with appropriate HTTP status codes. Never leak stack traces to the client in production.
- **Queue consumer**: Errors are caught per-message and logged to telemetry. Failed messages are retried by the Queue. A retry starts at the position in its message, and what is already stored is recognized as unchanged.
- **Middleware**: Auth and validation middleware return early with 4xx responses. Rate limit middleware includes `Retry-After` headers.

### Telemetry

All observable events should write a `TelemetryEnvelope` to KV via `logEvent()` or `logIngestionEvent()`. This is the standard observability format for the Stackbilt ecosystem. Include:

- `requestId` for correlation
- `category` for filtering (`request`, `ingestion`, `error`, `auth`)
- `durationMs` for performance tracking
- Structured `data` or `error` payloads

## Pull Request Process

1. **Branch**: Create a feature branch from `main`.
2. **Checks**: Ensure `npm run type-check`, `npm test` and `npm run verify:adf` pass before opening a PR.
3. **Module discipline**: Verify no file exceeds 400 lines (`wc -l src/**/*.ts`).
4. **Description**: Include a summary of changes and any architectural decisions.
5. **Review**: PRs require at least one approval before merging.

## Adding a New Route

1. Create a new file in `src/routes/` (e.g., `src/routes/topics.ts`).
2. Export a `Hono` instance with your route handlers.
3. Mount it in `src/index.ts` with the appropriate auth and rate limit middleware.
4. Add the endpoint to the root `/` endpoint listing.
5. Document it in `openapi.yaml` and `docs/API.md`.

## Adding a New Library Module

1. Create a new file in `src/lib/`.
2. Export typed functions or classes — no side effects at module level.
3. Add tests in `src/lib/__tests__/`.
4. Update `src/lib/types.ts` if new bindings or context variables are needed.

## Reporting Issues

Open an issue on GitHub with:
- Steps to reproduce
- Expected vs actual behavior
- Relevant error messages or telemetry output

## OSS Hygiene

This is a public repository. Do not commit local/personal tooling artifacts.

Blocked files and patterns:
- `CLAUDE.local.md`, `AGENTS.override.md`, `GEMINI.md`, `copilot-instructions.md`, `*.instructions.md`
- `.cursorrules`, `.cursor/rules/*`, `.windsurfrules`, `.clinerules`
- any `CLAUDE.md` or `AGENTS.md` outside the repository root
- `*.pre-adf-migrate.bak` and Charter backups
- `.charter/telemetry/*`
- `.env`, `.dev.vars` and variants such as `.env.production`, except `.env.example` and `.dev.vars.example`

## Agent Instructions

The root `CLAUDE.md` and `AGENTS.md` are compiled from `.ai/` by [Charter](https://github.com/Stackbilt-dev/charter). Do not edit them by hand. Edit the `.adf` file, then recompile and check:

```bash
npm run adf:compile
npm run verify:adf
```

Do not use the `--target all` command that the header of the compiled files prints. It also records `GEMINI.md` and `.cursorrules` in `.ai/manifest.adf`. This repository ignores those two files, so CI then fails because they are missing, while the check still passes on your computer.

Keep personal notes in `CLAUDE.local.md`, which is gitignored. Before you pull this for the first time, move a personal `CLAUDE.md` or `AGENTS.md` there: they used to be gitignored, and Git overwrites ignored files without a warning.

`npm run verify:adf` also runs in CI. It fails when the compiled files are stale, a file is over its line limit, or a `.ts`, `.tsx`, `.js` or `.jsx` file contains a one-line empty `catch` or a common Node built-in import such as `from 'node:fs'`. It does not scan `.mjs` files and reads one line at a time. Review still has to catch an empty `catch` that spans lines or holds only a comment, `.catch(() => {})`, and forms like `import('node:fs')`. To run Charter's checks before each commit, you can install its hook: `npx --no-install charter hook install --pre-commit`. This is optional.
