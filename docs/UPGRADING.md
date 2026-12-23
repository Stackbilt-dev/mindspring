# Upgrading to v0.5

`npm run setup` creates the new index, the new tables and the metadata indexes, and deploys. If you use it, skip the first step of both sections. The other steps are still needed. The [changelog](../CHANGELOG.md) lists what breaks: for example, a `read` key can no longer create or change notebooks.

```bash
git pull
npm install
npx wrangler login
npm run setup
```

If `git pull` stops because you changed `wrangler.toml`, for example to add your IDs, keep a copy and take the new file:

```bash
cp wrangler.toml my-wrangler.toml
git checkout wrangler.toml
git pull
```

You do not need the IDs any more. Copy your other changes to the new file, such as another `CHAT_MODEL`. If your copy has another `name` for the Worker, put that name in the new file before you run setup: otherwise setup makes a second, empty installation. Setup stops, and changes nothing, if the storage in `wrangler.toml` is not what your Worker uses.

If your Worker has no `ADMIN_KEY` secret yet, setup creates one and prints it. The keys you have keep working.

You can also deploy with `npx wrangler deploy`. Then do the first step of both sections before it. It does not compare the names in `wrangler.toml` with your Worker, as setup does.

`MINDSPRING_URL` is the address of your deployment, and `ADMIN_KEY` an `admin` key.

## Conversations

Conversations are now stored in D1 and in a new Vectorize index. Those from earlier versions have to be imported again, from the uploads that are still in R2. You need the D1 database for this, also if you had left it out before.

1. Before deploying, create the index, its metadata indexes and the tables. The metadata indexes are for filters by date and source, which search does not have yet. Vectorize leaves out what was stored before they exist. If you missed that, see "If the metadata indexes came too late" below:

   ```bash
   npx wrangler vectorize create mindspring-messages --dimensions=512 --metric=cosine
   npx wrangler vectorize create-metadata-index mindspring-messages --property-name=create_time --type=number
   npx wrangler vectorize create-metadata-index mindspring-messages --property-name=source --type=string
   npx wrangler d1 migrations apply mindspring-db --remote
   ```

2. Deploy, then start the import with an `admin` key:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/reindex" -H "Authorization: Bearer $ADMIN_KEY"
   ```

   It runs in the background, one file at a time, oldest first. Until it has finished, search does not cover everything, and the search page says so. New uploads wait their turn in between.

3. Check progress with a `GET` to the same address. `problem` says why it is waiting, and `last_error` has the error itself. If `problem` says that nothing has happened for two hours, send the `POST` again: it continues where it was. When `phase` is `finished`, look at `incomplete_files`. It lists files that failed or were imported in part, and old records (`conv:…`) that could not be copied. A new `POST` then goes through all files again and tries failed ones again, without storing or embedding unchanged conversations a second time.

4. When you are satisfied, delete the old vectors. Each call handles 50 records. Repeat it with the returned `next_cursor` as `cursor` until `next_cursor` is null:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/reindex/cleanup" \
     -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
     -d '{"cursor": ""}'
   ```

A conversation whose file is no longer in R2 is copied from its old record, as one plain-text message. Importing a file that contains it replaces the copy. The old records stay in KV. Conversations in which only hidden messages, model reasoning, Claude's tool calls or empty prompts are left are not imported.

### If the metadata indexes came too late

Importing again does not help by itself, because it skips unchanged conversations. This marks every conversation as not indexed yet, and deletes nothing:

```bash
npx wrangler d1 execute DB --remote --command "UPDATE conversation_chunks SET embedded = 0; UPDATE conversations SET ready = 0"
```

Then start the import as in step 2. It makes every vector again, which costs as much as the first time. Until it has finished, conversations it has not reached can be found by keyword only. If you removed files from R2 by hand, upload those exports again.

## Notebooks

Notebook search now filters inside Vectorize, which needs a metadata index. Content added before that index exists is not searchable until it is written again.

1. Before deploying, create the index. Do this even if you have no notebooks yet, or the first one you add will not be searchable:

   ```bash
   npx wrangler vectorize create-metadata-index mindspring-conversations --property-name=notebook_id --type=string
   ```

2. Deploy. If you already have notebook content, call this with an `admin` key. Each call handles 20 chunks. Repeat it with the returned `next_cursor` as `cursor` until `next_cursor` is null:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/notebook-vectors/rewrite" \
     -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
     -d '{"cursor": ""}'
   ```

`missing` lists chunks that Vectorize does not have. Later runs list them again. To make their text searchable, add the source again; its other chunks are then stored twice. Until you finish, notebook search and chat can leave out older chunks without saying so. Conversation search does not need these steps.
