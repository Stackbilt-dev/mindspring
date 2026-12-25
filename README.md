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
- A [Cloudflare account](https://dash.cloudflare.com/sign-up) with the [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/), and an [R2 subscription](https://developers.cloudflare.com/r2/get-started/) for file storage: a checkout in the Cloudflare dashboard, with free monthly usage included. See [what it costs](#limits).
- Your export. **Ask for it now**, because it can take a while: OpenAI says up to 7 days. Go to the settings of [ChatGPT](https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data) or [Claude](https://privacy.claude.com/en/articles/9450526-how-can-i-export-my-claude-data). You get a link that works for 24 hours, and Claude's may work only once. ChatGPT Business and Enterprise have no export for yourself. In Claude Team and Enterprise, an owner has to allow it, and the mobile apps cannot export.

**1. Install.** Run this in a terminal. `wrangler login` opens your browser to connect your account, and `npm run setup` creates everything in it and deploys:

```bash
git clone https://github.com/Stackbilt-dev/mindspring.git
cd mindspring
npm install
npx wrangler login
npm run setup
```

Setup prints an **admin key** once. Store it in a password manager. Nobody can use your deployment without a key, also not right after it was deployed. If setup stops, it says which command failed. Fix that and run it again. If you have more than one Cloudflare account, put the ID of the one to use in a file called `.env`, as `CLOUDFLARE_ACCOUNT_ID=<id>`.

**2. Upload your export.** Open the address that Wrangler printed (`https://mindspring.<your-subdomain>.workers.dev`), enter the admin key in **Settings**, and drop the .zip on the **Upload** page. Your browser takes the conversations out of it, and uploads no images or other files. Keep the page open until the upload is done. The import then goes on without it. Keywords can be found as soon as a conversation is imported. Search by meaning follows when Vectorize has processed it: in a test with up to 1,500 conversations, that took between a few seconds and a little over two minutes.

If your export came as several .zip files, drop them all: the page says which ones have no conversations. If your browser unpacked the .zip, see [which files to choose](docs/API.md#upload--ingestion). If you only got a `manifest.json` from Claude, open it and download the files it links to.

Upload a newer export whenever you like: what changed is updated, and the rest stays as it is. A chat that you deleted in ChatGPT or Claude stays in MindSpring.

**To update MindSpring**, run `git pull`, `npm install` and `npm run setup`. Your data and your keys stay. From a version before v0.5, or if you changed `wrangler.toml`, first read [UPGRADING.md](docs/UPGRADING.md).

## Use it from your own tools

Create a key that can only read, and search. These commands are for bash. On Windows, use Git Bash, which comes with Git.

```bash
MINDSPRING_URL=https://mindspring.<your-subdomain>.workers.dev
ADMIN_KEY=<the key that setup printed>

curl -X POST "$MINDSPRING_URL/api/auth/keys" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name": "my-laptop", "scope": "read"}'

READ_KEY=<the apiKey in the reply, which is shown only once>
curl "$MINDSPRING_URL/api/search?q=retry+with+backoff&limit=5" -H "Authorization: Bearer $READ_KEY"
```

Each result has the text that matched and a `url` that opens the message. All endpoints are in [docs/API.md](docs/API.md) and [`openapi.yaml`](openapi.yaml). Agents can also write: today to notebooks, over the [API](docs/AGENT_API_GUIDE.md). They can also [save memories](docs/API.md#memories) with one call. Searching those, and a remote MCP server for reading and writing, are [planned](ROADMAP.md) and do not exist yet.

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
- Imports read the file as a stream, 100 conversations at a time, and continue where they were if a run fails. If an import keeps failing with an error, the upload is marked as failed after three retries, with the reason.

The reasons are in [conversation-storage.md](docs/design/conversation-storage.md).

## Privacy

- **Where your conversations are:** in your own Cloudflare account. R2 keeps the files you upload, D1 (a database) the messages, and Vectorize the search index. KV has keys, logs and progress, and conversations from before v0.5. Text in notebooks is in D1, KV and Vectorize. The Worker's code calls no service outside Cloudflare, and sends nothing to the makers of MindSpring.
- **What Cloudflare processes:** all of it. Text goes to Workers AI to make embeddings, and for chat. See [what Cloudflare says about that data](https://developers.cloudflare.com/workers-ai/platform/data-usage/).
- **Who can read it:** anyone with a key, and anyone with access to your Cloudflare account. The address itself is public. One deployment is for one person: every `read` key can read everything.
- **In your browser:** the web page keeps your key in the browser's local storage. It loads nothing from other servers, unless you set another API endpoint in **Settings**.
- **Logs:** MindSpring keeps the time, path, status and key name of requests with a working key, and the errors of imports, for 7 days. The last error of an import is also kept with its upload. A path can hold the ID of a conversation, but not what you searched for. Cloudflare's [own log](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) would hold that, so `wrangler.toml` limits it to error messages, for up to 7 days. An error message can quote a few words of your text.
- **Deleting:** one conversation, one upload or everything, through the [API](docs/API.md#deleting). **Read the rules there first.** Deleting an upload also deletes the conversations in it that no newer upload has, or has only in an older version. For your newest export, or your only one, that can be your whole history. Importing another file that has them brings them back. So delete a private conversation by itself, and before its upload. Deleting one conversation leaves the export files you uploaded, and they still contain it. Some copies are [out of reach](docs/design/deletion.md#what-deleting-does-not-reach), such as D1's own history of up to 30 days.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Limits

- **Cost:** the Workers Paid plan is at least [$5 a month](https://developers.cloudflare.com/workers/platform/pricing/), and use beyond what it includes costs extra. The AI models have [their own prices](https://developers.cloudflare.com/workers-ai/platform/pricing/): making a million tokens of conversations searchable costs $0.0017, and about 60 million a day are within the free daily allowance. Chat uses the same allowance, faster. Storage, the database and the search index are billed on their own beyond what the plan includes. What a large history costs in practice was not measured.
- **Tested so far:** on a real Cloudflare account with up to 4,000 made-up conversations, including an upgrade from v0.4. Not yet with a real export.
- **Free plan:** not tested. Its limits include 10 ms of CPU time per request, 1,000 KV writes a day (MindSpring writes to KV on every API request with a working key, and for `/api/memories` once an hour per key), 100,000 D1 rows written a day, and [5 million stored vector dimensions](https://developers.cloudflare.com/vectorize/platform/pricing/). At 512 each, that is about 9,700 passages, so a large history does not fit.
- **What is imported:** in ChatGPT, the messages on the branch of the conversation you kept, and in Claude, all messages in the export. That includes the **text of documents you attached in Claude**, and code, tool output and quoted web pages in ChatGPT. ChatGPT's other branches, hidden messages, model reasoning and Claude's tool calls cannot be searched, but stay in the uploaded file. The upload page says how many there were: keep it open until the import is done if you want to know. Images, audio and other files are only named, as `[Image]`, `[Audio]` or `[Attachment: name]`.
- **Formats:** ChatGPT and Claude exports. Exports from other AI apps are not supported.
- **Search:** keywords are looked up in messages, not in titles. Meaning is compared with the 100 closest passages, and `incomplete: true` says when others may be missing.
- **Deleting has no undo.** What was deleted with an upload comes back only by importing a file that has it, and a conversation that you deleted by itself only if you also [allow it](docs/API.md#deleting), or after you delete everything. There are no buttons for it on the web page yet.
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

Built by [Stackbilt](https://stackbilt.dev). [MIT License](LICENSE), except the fonts in `frontend/fonts`, which have the SIL Open Font License.
