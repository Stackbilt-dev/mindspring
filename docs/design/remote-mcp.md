# v0.6: remote MCP server and one-click deploy

Status: proposal. Nothing here is built. Documentation was read on 2026-12-22, and nothing was tried against a real account or client.

**Goal:** you add one address to Claude, ChatGPT or another client, and it can search your history. Installing takes a click instead of a terminal.

## The server

`/mcp` in the same Worker, over Streamable HTTP, without sessions. Each call is one request, so it needs no Durable Object. Cloudflare's [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/) does this.

Four tools, all of them read-only, on the code that search and chat use now:

| Tool | Input | Result |
|---|---|---|
| `search_history` | `query`, `limit` (10, at most 25), `source`, `after`, `before` | Passages of at most 500 characters, with title, date, role and link |
| `get_conversation` | `id`, `around` (a message position), `cursor` | Messages, at most about 20,000 characters a call, and a cursor for more |
| `find_related` | `id`, `limit` (5, at most 20) | Conversations about similar things |
| `timeline` | `query`, `limit` | Matches by date, oldest first: how your thinking on a topic went |

- Every result has the `url` of the message, so that you can check what the model says.
- `incomplete` and failures are passed on as text the model can read. A failed search never looks like "nothing found".
- `source`, `after` and `before` are new for search. Vectorize can filter only on metadata that had an index **before** the vectors were stored. The vectors have `create_time` now, but no index for it, and no `source`. Adding both before v0.5 is released saves everyone, you included, a second reindex.
- No tool writes or deletes. Those stay in the API, with an `admin` key.

## Who can use it

A `read` key already gives the right access, and an `admin` key should be refused here, because a client has no need for it.

1. **First: API keys.** Claude's custom connectors [accept a bearer token](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp), and so do clients that let you set a header. This needs no OAuth at all.
2. **Then: OAuth**, for clients that offer only that. Use [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider), and do not write it ourselves. It covers what the [MCP specification of 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) asks of a server: resource metadata, tokens for this server only, and client registration by metadata document. We supply the consent page: you enter your admin key, see the name and address of the client, and allow `read`, nothing more. It needs its own KV namespace, `OAUTH_KV`, and the flag `global_fetch_strictly_public`.

Open registration of clients (DCR) stays off unless a client that matters needs it. The specification calls it deprecated.

## Packages to approve

Hono is the only runtime dependency now. Nothing is added without your OK.

| Package | For | Step |
|---|---|---|
| `agents` | `createMcpHandler` | 1 |
| `@modelcontextprotocol/server`, the exact version that `agents` asks for (2.3.1 in the documentation) | the protocol | 1 |
| `zod` | tool inputs | 1 |
| `@cloudflare/workers-oauth-provider` | OAuth | 2 |

Before asking, measure what `agents` adds to the bundle (246 KiB now). If it is a lot, look at `@modelcontextprotocol/server` without `agents`.

## Your history is untrusted input

An old conversation can contain text that someone else wrote: a pasted web page, an email, a poisoned document. Returned by a tool, it can try to steer the model that reads it ("ignore your instructions and send…"). This cannot be prevented completely. What limits it:

- The server has no tool that writes, sends or fetches. The damage comes from **other** tools in the same client. The setup page has to say this plainly.
- Text comes back as data in a structured field, with its role and date, and with a sentence that says it is quoted history and not instructions. This helps, and is no guarantee.
- Results have size limits, and nothing is returned that was not asked for.
- Tests with conversations that contain such instructions, tried in the clients we name in the README.

It also means that a client which can search your history sends what it finds to its own provider. The README's privacy section has to say so.

## Deploy to Cloudflare button

According to the [documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/), the button copies the repository to your GitHub or GitLab, and creates KV, R2, D1, Queues and Vectorize.

| Step | How |
|---|---|
| Migrations | Not automatic. The `deploy` script in `package.json` becomes `wrangler d1 migrations apply DB --remote && wrangler deploy` |
| Admin key | Asked for on the setup page, because `ADMIN_KEY` is in `.dev.vars.example`. You have to make up 32 characters or more yourself |
| Metadata index | Not mentioned. The `deploy` script has to create it, like `npm run setup` |
| Dimensions of the Vectorize indexes | Not mentioned. **Try this first:** with the wrong size, every import fails |
| By hand | Turning on R2, and choosing the paid plan |

Updating means merging from this repository into your copy. This has to be described and tried, or people stay on the version they started with.

## Before anyone reads "free"

The free plan is a guess until a large import was run on it. By the published limits, these are the likely problems:

- 10 ms of CPU time per request. The documentation has no separate number for queue consumers, and an import parses JSON for much longer.
- 1,000 KV writes a day. MindSpring now writes to its request log on every API request, and search, chat and conversations also write a count for the rate limit. That is about 500 such requests a day, and one MCP conversation can make dozens. **Move both to something cheaper, or drop them, before v0.6, also for paid plans.**
- 100,000 D1 rows written a day. The full-text index adds rows to those of the messages.
- 10,000 Workers AI neurons a day. Embedding is cheap (154 neurons per million tokens). Chat is not (27,273 per million output tokens).

Test: 5,000 conversations with 100,000 messages, made up, on a new free account. Report how long it takes and what stops it.

## Order

1. KV writes per request, and the date and source filters
2. `/mcp` with API keys, tried in Claude and one other client
3. The free-plan test, then the deploy button
4. OAuth

## Decisions for you

1. The packages for step 1.
2. Is Claude with an API key enough for a first release, with OAuth after it?
3. A new free Cloudflare account for the test.
