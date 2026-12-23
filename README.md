<div align="center">
<img src="assets/banner.png" alt="MindSpring" width="100%" />
</div>

# MindSpring

**Every conversation you've ever had with AI, finally searchable.**

MindSpring takes your ChatGPT and Claude exports and makes them one searchable history, with a web page and an API. It runs in your own Cloudflare account. MIT license.

<!-- TODO before v0.5: demo GIF. Upload an export .zip, search, open the message, ask in chat. Use made-up conversations. -->

## What you can ask

- *"that regex for German phone numbers"*: finds the message, not only the conversation, also when you wrote it in other words
- *"ECONNRESET keepAlive"*: exact words and error messages count too
- *"What have I decided about pricing, and did I change my mind?"*: chat answers from your conversations, with links to the messages it used
- What else did I discuss about this? Every conversation shows similar ones

## Quick start

You need:

- [Node.js](https://nodejs.org/) 22.19 or later, and Git
- A [Cloudflare account](https://dash.cloudflare.com/sign-up) with [R2 turned on](https://dash.cloudflare.com/?to=/:account/r2) and the [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/). See [what it costs](#limits).

**1. Install.** This creates everything in your account and deploys:

```bash
git clone https://github.com/Stackbilt-dev/mindspring.git
cd mindspring
npm install
npx wrangler login
npm run setup
```

Setup prints an **admin key** once. Store it in a password manager. Nobody can use your deployment without a key, also not right after it was deployed. If setup stops, it says which command failed. Fix that and run it again. If you have more than one Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID` to the one to use.

**2. Get your export** from [ChatGPT](https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data) or [Claude](https://privacy.claude.com/en/articles/9450526-how-can-i-export-my-claude-data). You ask for it in the settings, and get a .zip to download later. Claude's link works for 24 hours.

**3. Upload it.** Open the address that Wrangler printed (`https://mindspring.<your-subdomain>.workers.dev`), enter the admin key in **Settings**, and drop the .zip on the **Upload** page. Your browser takes the conversations out of it. Images and attachments are not uploaded. If your export came as several .zip files, drop them all: the page says which ones have no conversations. If you only got a `manifest.json` from Claude, open it and download the files it links to.

Upload a newer export whenever you like: what changed is updated, and the rest stays as it is.

**To update MindSpring**, run `git pull`, `npm install` and `npm run setup`. Your data and your key stay. From a version before v0.5, or if you changed `wrangler.toml`, first read [UPGRADING.md](docs/UPGRADING.md).

## Use it from your own tools

Create a key that can only read, and search:

```bash
curl -X POST "$MINDSPRING_URL/api/auth/keys" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name": "my-laptop", "scope": "read"}'

curl "$MINDSPRING_URL/api/search?q=retry+with+backoff&limit=5" -H "Authorization: Bearer $READ_KEY"
```

Each result has the text that matched and a `url` that opens the message. All endpoints are in [docs/API.md](docs/API.md) and [`openapi.yaml`](openapi.yaml). A remote MCP server, so that AI clients can search your history themselves, is [planned](ROADMAP.md) and does not exist yet.

## How it works

```
export .zip → browser → R2 → Queue → conversations and messages in D1
                                   → vectors in Vectorize (embeddings from Workers AI)

search → keywords in D1 + meaning in Vectorize → one list, each result linked to its message
chat   → the 8 best conversations → a Workers AI model → answer with sources
```

- One Cloudflare Worker serves the API, the web page and the import. [Hono](https://hono.dev/) is its only dependency.
- Each question and its answer is one vector, or several if they are long. The model is `@cf/google/embeddinggemma-2` with 512 dimensions.
- Keyword and vector results are merged by rank. A phrase that few conversations contain goes first.
- Imports read the file as a stream, 100 conversations at a time, and continue where they were if a run fails.

The reasons are in [conversation-storage.md](docs/design/conversation-storage.md).

## Privacy

- **Where your conversations are:** in the R2 bucket, D1 database, Vectorize index and KV namespace that setup creates in your Cloudflare account. The Worker's code calls no service outside Cloudflare, and sends nothing to the makers of MindSpring.
- **What Cloudflare processes:** all of it. Text goes to Workers AI to make embeddings, and for chat. See [what Cloudflare says about that data](https://developers.cloudflare.com/workers-ai/platform/data-usage/).
- **Who can read it:** anyone with a key, and anyone with access to your Cloudflare account. The address itself is public. One deployment is for one person: every `read` key can read everything.
- **In your browser:** the web page keeps your key in the browser's local storage, and loads its fonts from Google, which sees that a page asked for them.
- **Request log:** the time, path, status and key name of each request are kept for 7 days. A path can hold the ID of a conversation, but not what you searched for.
- **Deleting:** one conversation, one upload or everything, through the [API](docs/API.md#deleting). Some copies are [out of reach](docs/design/deletion.md#what-deleting-does-not-reach), such as D1's own history of up to 30 days.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Limits

- **Cost:** the Workers Paid plan is at least [$5 a month](https://developers.cloudflare.com/workers/platform/pricing/), and use beyond what it includes costs extra. The free plan has not been tested. Its limits include 10 ms of CPU time per request, 1,000 KV writes a day (MindSpring writes to KV on every API request) and 100,000 D1 rows written a day.
- **What is imported:** text you and the model wrote, on the branch of the conversation you kept. Hidden messages, model reasoning, tool calls, images and attachments are left out, and the upload page says how many.
- **Formats:** ChatGPT and Claude exports. Exports from other AI apps are not supported.
- **Search:** keywords are looked up in messages, not in titles. Meaning is compared with the 100 closest passages, and `incomplete: true` says when others may be missing.
- **Deleting has no undo,** and there are no buttons for it on the web page yet.
- **Notebooks** (`/api/v2`) are [experimental](docs/NOTEBOOKS.md).

## Development

```bash
npm install
npm run type-check
npm test
npm run verify:adf
```

To run it locally, and for the conventions, see [CONTRIBUTING.md](CONTRIBUTING.md). The structure is in [ARCHITECTURE.md](ARCHITECTURE.md), and what comes next in [ROADMAP.md](ROADMAP.md).

| Setting in `wrangler.toml` | |
|---|---|
| `CHAT_MODEL` | Workers AI model for chat. Cloudflare retires models, so look in the [catalog](https://developers.cloudflare.com/workers-ai/models/) if chat says that yours is gone |

Built by [Stackbilt](https://stackbilt.dev). [MIT License](LICENSE).
