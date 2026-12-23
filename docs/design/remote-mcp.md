# v0.6: remote MCP server and one-click deploy

Status: proposal. Nothing here is built. Documentation was read on 2026-12-22 and 23, and nothing was tried against a real account or client.

**Goal:** you add one address to Claude, ChatGPT or another client, and it can search your history.

## The server

`/mcp` in the same Worker, over Streamable HTTP, without sessions, so it needs no Durable Object. Four tools, all read-only:

| Tool | Input | Result |
|---|---|---|
| `search_history` | `query`, `limit` (10, at most 25), `source`, `after`, `before` | Passages of at most 500 characters, with title, date and link |
| `get_conversation` | `id`, `around` (a message position), `cursor` | Messages with role and date, at most about 20,000 characters a call, and a cursor for more |
| `find_related` | `id`, `limit` (5, at most 20) | Conversations about similar things |
| `timeline` | `query`, `limit` | Matches by date, oldest first: how your thinking on a topic went |

- Every result has the `url` of the message, so that you can check what the model says.
- `incomplete` and failures are passed on as text the model can read. A failed search never looks like "nothing found".
- **Dates and sources need work on the index.** Vectorize filters only on metadata that had an index before the vectors were stored. Vectors now hold the start of the *conversation*, without an index, and no source. A message from May in a conversation begun in January would be missed. Storing the date of the passage (or of the conversation, or none if both are unknown) and the source, with indexes, **before v0.5 is released** avoids a second reindex. Keyword search needs the same filters in D1.
- `/mcp` is outside `/api`, so it needs its own rate limit, size limit and request log. Without a limit, a leaked key can run embeddings at your cost.

## Who can use it

Only `read` keys. `ingest` and `admin` keys are refused, because a client has no need for them.

1. **First: API keys.** Claude's custom connectors [accept a bearer token](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp), and so do clients that let you set a header.
2. **Then: OAuth. ChatGPT needs this:** its [documentation](https://developers.openai.com/api/docs/guides/developer-mode) lists only OAuth or no authentication. Use [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider), and do not write it ourselves. It covers what the [MCP specification of 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) asks. It needs a KV namespace `OAUTH_KV`, and for the way of registering clients that the specification prefers, the flag `global_fetch_strictly_public`.

For OAuth, these have to be designed first:

- **Both kinds of access.** The library can be told to accept our keys too (`resolveExternalToken`), but by its own documentation that is outside the MCP rules for authorization. Proposal: keys keep `/mcp`, and OAuth gets a path of its own. ChatGPT then uses another address than Claude with a key.
- **The address of the server.** The library has to know it exactly, and every installation has another one.
- **The consent page**, where you type a `read` key. That is enough to allow reading, and a copy of the page made to steal keys would not get your admin key. A client can call itself anything. The page shows the host of the redirect address, warns when it is `localhost`, escapes everything, cannot be framed, and is protected against CSRF. The library has helpers for this.
- **Seeing and revoking** what you allowed. Revoking the key that allowed it should end it too.

## Packages to approve

Hono is the only runtime dependency now. The first package brings two more: `@modelcontextprotocol/core` and `@opentelemetry/api`.

| Package | For | Needed for |
|---|---|---|
| `@modelcontextprotocol/server` | The protocol. It has its own `createMcpHandler` | `/mcp` |
| `zod` | Tool inputs | `/mcp` |
| `@cloudflare/workers-oauth-provider` | OAuth | OAuth |

Cloudflare's `agents` is not needed. It wraps the first package, and checks the `Origin` and `Host` headers, for which that package has functions too. A test bundle with one tool is about 1,340 KiB without `agents`, and MindSpring is 247 KiB now. The limit is 64 MiB. Starting time and CPU time are still to be measured.

## Your history is untrusted input

An old conversation can contain text that someone else wrote: a pasted web page, an email. Returned by a tool, it can try to steer the model that reads it ("ignore your instructions and send…"). This cannot be prevented completely. What limits it:

- The server has no tool that writes, sends or fetches. The damage comes from **other** tools in the same client. The setup page has to say this plainly.
- **It also works the other way round.** A web page that the client reads can tell the model to search your history and send the result out. Connecting this server opens the whole history to whatever else that client reads. The setup page has to say this too.
- Text comes back as data in a structured field, with a sentence that says it is quoted history and not instructions.
- Tests with conversations that contain such instructions, in the clients we name in the README.

A client that searches your history also sends what it finds to its own provider. The README has to say so.

## Deploy to Cloudflare button

According to the [documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/), the button copies the repository to your GitHub or GitLab, and creates KV, R2, D1, Queues and Vectorize. **Try these on a real account before building on it:**

| Question | Why |
|---|---|
| May the `deploy` script change D1 and Vectorize? | It has to apply migrations and create metadata indexes. The [token that is made for it](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#api-token) does not list D1, Vectorize or Queues, although the button's page recommends migrations there. Choosing your own token is possible, but no longer one click |
| Does it make the Vectorize indexes with the right dimensions? | Not mentioned. With the wrong size, every import fails |
| Does it work without resource IDs in `wrangler.toml`? | The page asks for default values, and ours has none on purpose |
| How do you update? | By merging from this repository into your copy, or people stay on their first version |

The script runs on every push, so it has to check what exists, as `npm run setup` does. The admin key is asked for on the setup page, and you make it up yourself: with fewer than 32 characters it does not work, so the page has to say so. R2 and the paid plan stay work by hand.

## The free plan does not fit a large history

Cloudflare's published limits already answer this:

- **5 million stored [vector dimensions](https://developers.cloudflare.com/vectorize/platform/pricing/).** At 512 each, that is about 9,700 passages, or fewer than 9,700 questions with their answers. The paid plan includes 10 million, and 100 million more cost $0.05.
- **50 [D1 queries](https://developers.cloudflare.com/d1/platform/limits/) per run.** An import run makes about 51, so it would need smaller runs. A database holds 500 MB.
- **100,000 D1 rows written a day.** Indexes count too, so 100,000 messages take more than two days.
- **1,000 KV writes a day.** Every API request writes to the request log, and most also a count for the rate limit: about 500 requests a day. **Replace or drop both before v0.6.** That changes the log that `GET /api/telemetry` reads.
- **CPU time.** 10 ms per request. For imports the documentation contradicts itself: [Queues](https://developers.cloudflare.com/queues/platform/limits/) says 30 seconds on both plans, and also that the limits of Workers apply.

So the README should not suggest "free" for a whole history. A test is worth it only if you want to offer it for small ones, with 1,000 made-up conversations of 5 questions each.

## Order

1. Date and source in the index, before v0.5 is released
2. KV writes per request
3. `/mcp` with API keys, tried in Claude and one other client
4. OAuth, tried in ChatGPT
5. The deploy button, if the questions above have good answers

## Decisions for you

1. Date and source in the index before v0.5 is released? This is the only one that cannot wait.
2. The two packages for `/mcp`.
3. Is Claude enough for a first release? ChatGPT has to wait for OAuth.
4. May the request log in KV go, or become optional?
5. Do you want to offer the free plan for small histories? Then I need a new free account for the test.
