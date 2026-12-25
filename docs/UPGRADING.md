# Upgrading to v0.5

`npm run setup` creates the new index, the new tables and the metadata indexes, and deploys. If you use it, skip the first step of both sections. The other steps are still needed. The [changelog](../CHANGELOG.md) lists what breaks: for example, a `read` key can no longer create or change notebooks.

```bash
git pull
npm install
npx wrangler login
npx wrangler d1 export mindspring-db --remote --output=../mindspring-backup.sql
```

The last line saves a copy of your notebooks beside the MindSpring folder. Without a D1 database it says that it cannot find one: then go on. While it runs, the database answers no other requests. Check that the file is there, then run setup:

```bash
npm run setup
```

**Export before setup, not after.** v0.5 adds a full-text index, and D1 cannot import an export of a database that has one. Later you can still save everything in a file that other SQLite programs read, by adding `--compatibility=sqlite3_cli_only`. Cloudflare can also [restore the database](https://developers.cloudflare.com/d1/reference/time-travel/) to any minute of the last 30 days, or 7 on the free plan. That replaces what is in it now.

If `git pull` stops because you changed `wrangler.toml`, for example to add your IDs, keep a copy and take the new file:

```bash
cp wrangler.toml my-wrangler.toml
git checkout wrangler.toml
git pull
```

You do not need the IDs any more. Copy your other changes to the new file, such as another `CHAT_MODEL`. If your copy has another `name` for the Worker, put that name in the new file before you run setup: otherwise setup makes a second Worker, which uses the same database, files and search indexes as yours. Setup stops, and changes nothing, if the storage in `wrangler.toml` is not what your Worker uses.

If your Worker has no `ADMIN_KEY` secret yet, setup creates one and prints it. The keys you have keep working.

If the database update stops with `duplicate column name: deleted_at`, your notebook tables were made without Wrangler's list of migrations, for example with `wrangler d1 execute`. Nothing is lost: that migration was undone. Check that `sources` has the column, and only then note the migration as done:

```bash
npx wrangler d1 execute mindspring-db --remote --command "SELECT name FROM pragma_table_info('sources') WHERE name = 'deleted_at'"
npx wrangler d1 execute mindspring-db --remote --command "INSERT INTO d1_migrations (name) VALUES ('0003_mindspring_v2_phase1_soft_delete_and_types.sql')"
```

Then run setup, or `npx wrangler d1 migrations apply mindspring-db --remote`, again.

You can also deploy with `npx wrangler deploy`. Then do the first step of both sections before it. It does not compare the names in `wrangler.toml` with your Worker, as setup does.

`MINDSPRING_URL` is the address of your deployment, and `ADMIN_KEY` an `admin` key.

## Conversations

Conversations are now stored in D1 and in a new Vectorize index. Those from earlier versions have to be imported again, from the uploads that are still in R2. You need the D1 database for this, also if you had left it out before.

1. Before deploying, create the index, its metadata indexes and the tables. The metadata indexes are for filters by date and source, which search does not have yet. Vectorize leaves out what was stored before they exist, and importing again does not repair that. If you missed them, [open an issue](https://github.com/Stackbilt-dev/mindspring/issues) before you try to fix it. If you have no D1 database yet, first run `npx wrangler d1 create mindspring-db`:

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

3. Check progress with a `GET` to the same address. `problem` says why it is waiting, and `last_error` has the error itself. If `problem` says that nothing has happened for two hours, send the `POST` again: it continues where it was. When `phase` is `finished`, look at `incomplete_files`. It lists files that failed or were imported in part, and old records (`conv:…`) that could not be copied. A new `POST` then goes through all files again and tries failed ones again, without storing or embedding unchanged conversations a second time. Do not delete older uploads while a newer file is on that list: conversations that only the two of them have would be gone until the newer one is imported.

4. When you are satisfied, delete the old vectors. Each call handles 50 records. Repeat it with the returned `next_cursor` as `cursor` until `next_cursor` is null:

   ```bash
   curl -X POST "$MINDSPRING_URL/api/admin/reindex/cleanup" \
     -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
     -d '{"cursor": ""}'
   ```

A conversation whose file is no longer in R2 is copied from its old record, as one plain-text message. Importing a file that contains it replaces the copy. The old records stay in KV. Conversations in which only hidden messages, model reasoning, Claude's tool calls or empty prompts are left are not imported.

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

If the database update stops with `notebook content would be lost`, your database has only the first migration of v0.4, `0002`, and notebooks with content. Nothing in your database was changed. The next migration cannot keep that content, so [open an issue](https://github.com/Stackbilt-dev/mindspring/issues) before you go on.
