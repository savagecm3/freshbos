# Deploying Freshbos to Cloudflare

Freshbos runs only on Cloudflare Workers. One Worker serves the web app and the
API (TanStack Start), data lives in a SQLite-backed Durable Object, and
uploaded files live in R2. The quick version is in the
[README](../README.md#install); this page has the
details.

## How it is laid out

- **Worker:** `src/server.ts` (TanStack Start). It renders the HTML shell for
  app pages and handles `/api/*` with Start server routes. See
  [api-architecture.md](api-architecture.md).
- **Database:** a single SQLite-backed Durable Object (`FreshbosDatabaseDO`).
  The Worker always talks to the instance named `primary`, so one deployment
  holds one business. For several businesses, deploy the Worker several times
  under different names (the Worker `name` in `cloudflare.config.ts`), and
  give each one its own `FILES` bucket `name` too: deployments that share a
  bucket can overwrite each other's imported files. With the Deploy button,
  change the bucket name in the new copy before you upload anything. Schema
  migrations run inside the Durable Object on first use after each deploy.
- **Files:** receipts, logos and attachments go to the R2 bucket bound as
  `FILES` (`freshbos-receipts` by default).
  **No R2?** Cloudflare asks for a payment method to turn on R2, even on the
  free tier. Without one, remove the `FILES` binding from `cloudflare.config.ts`
  before deploying: files are then stored in the Durable Object's database,
  which the free Workers plan includes. Add R2 later at any time. New files then
  go to R2, and files already in the database keep working.
- **Static assets:** `pnpm run build` (`cf build`, which runs `vp build`)
  writes the Worker and the client bundle to `.cloudflare/output/`, which
  `cf deploy` uploads; Workers Assets serves the client bundle.
- **Config:** `cloudflare.config.ts` (the `cf` CLI's config format) declares
  the Worker, its bindings and the Durable Object class. It documents every
  variable.

## Prerequisites

- A Cloudflare account. Durable Objects with SQLite storage are available on
  the free plan. Turn on R2 once in the dashboard first (see
  [New or free Cloudflare account](#new-or-free-cloudflare-account-turn-on-r2-first)).
- Node.js 22.23+, 24.22+ or 26.12+ and `pnpm install`. The `cf` CLI is a pinned dev
  dependency, so use `pnpm exec cf`.

## New or free Cloudflare account: turn on R2 first

Freshbos runs on Cloudflare's free Workers plan. The one thing to do first is
turn on **R2**, Cloudflare's file storage, which Freshbos uses for uploaded files:
receipts, logos and invoice attachments. Cloudflare asks for a payment method
to turn on R2, even though small use like Freshbos's stays inside its free
allowance. Without this, the first deploy stops with
`R2 bucket 'freshbos-receipts' not found` (code 10085).

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/), open
   **Storage & databases → R2 → Overview** and complete the checkout to add R2
   (this is where the card goes; nothing is charged up front).
2. Run the deploy again: click **Deploy to Cloudflare** again, or, if the copy
   already exists, open the Worker → **Deployments** (Workers Builds) and retry
   the failed build. The deploy creates the `freshbos-receipts` bucket itself.

**What it costs.** R2 includes 10 GB of storage, 1 million writes and
10 million reads every month for free. Past that, storage is about $0.015 per
GB per month ($0.0185 for new R2 subscriptions from January 2027), and
downloads are always free
([R2 pricing](https://developers.cloudflare.com/r2/pricing/)). A phone photo
of a receipt is usually 0.5–3 MB, so as rough examples:

| You store                                             | About               | Monthly cost           |
| ----------------------------------------------------- | ------------------- | ---------------------- |
| 100 receipts a month for a year                       | 1,200 files, 2 GB   | $0.00 (free allowance) |
| 500 receipts a month for a year, plus PDF attachments | 7,000 files, 9 GB   | $0.00 (free allowance) |
| Several years of a busy business                      | 20,000 files, 30 GB | about $0.30–$0.40      |

Each upload is one write and each view is one read, so a single business never
gets near the 1 million / 10 million free operations.

**Don't want to add a card?** Remove the `FILES` binding from
`cloudflare.config.ts` in your copy and push. Freshbos then keeps uploads in
its database instead, which is included in the free plan. You can add R2 later
and existing files keep working (see [Configuration](#configuration)).

## One-click deploy

The [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/wesbos/freshbos)
button in the README does the first deploy for you: it copies the repository
into your GitHub account and deploys with Workers Builds (`npx cf build`, then
`npx cf deploy --prebuilt`) on every push to `main`. The first deploy creates
the Durable Object and R2 bucket. The button doesn't ask for secrets in
repositories that use `cf`: add `SETTINGS_ENCRYPTION_KEY` and `SETUP_TOKEN`
afterwards in the dashboard (Worker → Settings → Variables and Secrets).
Everything below about configuration, custom domains and backups still applies.

## First deploy (CLI)

```sh
pnpm exec cf auth login
pnpm run deploy   # cf deploy: builds, uploads, creates the R2 bucket named in cloudflare.config.ts
```

Open the printed URL and complete the setup wizard at `/`. The URL is public,
so whoever finishes setup becomes the owner. To stop a stranger from claiming
it first, the wizard asks for proof that you run the deployment: the
`SETUP_TOKEN` secret if you set one
(`pnpm exec cf workers secrets update SETUP_TOKEN --type secret_text`), otherwise a
one-time setup code the Worker prints to its log. Run
`pnpm exec cf observability tail --worker freshbos`, reload the setup page, and copy
the code. Then set `APP_URL` (see below) and deploy again.

To set secrets with the very first deploy, put them in a file and pass it
with `pnpm run deploy --secrets-file <file>`. This is the simplest way to
protect the setup page from the start. Prefer JSON
(`{"SETTINGS_ENCRYPTION_KEY": "...", "SETUP_TOKEN": "..."}`): in dotenv files
`cf` expands `$` characters. Keep the file outside the repository and delete
it afterwards. Once the Worker exists, add or change secrets with
`pnpm exec cf workers secrets update NAME --type secret_text`.

To check a build without deploying: `pnpm exec cf deploy --dry-run` (no Cloudflare
login needed). To run the built Worker locally: `pnpm run build && pnpm run
preview`.

## Configuration

Plain settings are `bindings.text()` entries under `env` in
`cloudflare.config.ts`. Secrets go in with
`pnpm exec cf workers secrets update NAME --type secret_text` (and in `.dev.vars`
for local development; see `.dev.vars.example`). `cloudflare.config.ts` lists
every variable. They are validated on the first request; problems are
reported in the Worker logs (`pnpm exec cf observability tail --worker freshbos`).

```ts
// cloudflare.config.ts
env: {
  ENVIRONMENT: bindings.text("production"),
  APP_URL: bindings.text("https://books.example.com"),
  // ...
}
```

Each secret command asks for the value (or reads it from stdin) and creates a
new Worker version with it. `cf deploy` keeps secrets that are already set.

```sh
openssl rand -base64 32 | pnpm exec cf workers secrets update SETTINGS_ENCRYPTION_KEY --type secret_text
pnpm exec cf workers secrets update EMAIL_API_KEY --type secret_text           # with EMAIL_PROVIDER=resend|postmark
pnpm exec cf workers secrets update STRIPE_SECRET_KEY --type secret_text
pnpm exec cf workers secrets update STRIPE_WEBHOOK_SECRET --type secret_text   # webhook URL: <APP_URL>/api/webhooks/stripe
```

Worker types are generated from `cloudflare.config.ts` into
`.cloudflare/types/`. `pnpm run check` and `pnpm run dev` refresh them, or
run `pnpm run cf-typegen`.

## Custom domain

Add a custom domain to the Worker in the Cloudflare dashboard (Workers &
Pages → your Worker → Settings → Domains & Routes), then set `APP_URL` to it.

## Email

Pick the provider in Settings → Email, or pin it with `EMAIL_PROVIDER`.

- **Cloudflare Email Service:** `EMAIL_PROVIDER=cloudflare` (or choose it in
  Settings). Uses the `EMAIL` `bindings.sendEmail()` binding in `cloudflare.config.ts`, so no
  API key. Onboard the From address's domain under Email Service → Email
  Sending in the dashboard (the domain must use Cloudflare DNS). Sending to
  arbitrary recipients needs the Workers Paid plan; on the free plan it only
  reaches verified destination addresses in your account. `pnpm run dev`
  simulates the binding and logs each message instead of sending it.
- **HTTP providers:** `EMAIL_PROVIDER=resend` or `postmark`, plus the
  `EMAIL_API_KEY` secret.
- **SMTP (any provider):** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` (or use
  Settings → Email). The Worker connects with Cloudflare TCP sockets: port 465
  (TLS) or 587 (STARTTLS, required before credentials are sent). Cloudflare
  blocks outbound port 25.

Without email configured, sending returns a clear error and nothing is marked
as sent.

**Notification emails** (Settings → Notifications) go to the account owner
when an online payment comes in, an automatic card charge fails, a client
accepts an estimate, or a recurring invoice is sent or can't be delivered.
Clients get a receipt when they pay online, or when you tick "Send client a
payment notification email" while recording a payment. They are queued with
the event and sent by the Durable Object alarm a moment later, so a slow or
failing mail provider never holds up the payment or webhook, and a retried
webhook doesn't send them twice. Links in them need `APP_URL`.

## Moving an existing database to the Worker

Import from FreshBooks (or keep any local Freshbos SQLite database) on your
computer, then copy it into the Durable Object:

```sh
pnpm run deploy
pnpm exec cf workers secrets update ADMIN_SEED_TOKEN --type secret_text   # 16+ characters; also put it in .env
pnpm run cf:export-seed --seed-url https://freshbos.<your-subdomain>.workers.dev
```

This posts the database in batches to `/api/admin/seed-sql` and uploads stored
files to `/api/admin/seed-r2/<key>`. Both need the `ADMIN_SEED_TOKEN` bearer
token and return 404 when the secret isn't set. Delete the secret when you are
done (`pnpm exec cf workers secrets delete ADMIN_SEED_TOKEN`). Treat everything under
`data/` as private financial data.

## Backups

**From the app (owners):** **Settings → Backups** has three things, each behind
your password again (and, if two-factor is on, a code from your authenticator app
or one of your backup codes, which is then used up):

- **Restore points.** Freshbos saves one before every update that changes the
  database, and before a backup file is restored. They use Cloudflare's
  [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)
  for the database Durable Object, so they take no space and no secret, and
  Cloudflare keeps them for 30 days. Restoring one puts the whole database back
  to that moment and restarts it; **Undo the last restore** goes back to just
  before the restore. Not available in local development. See
  [updating.md](updating.md#restore-points).
- **Download backup.** The same `database.sql` as `pnpm run backup` below,
  streamed to your computer. It holds password hashes, bank credentials and
  Settings secrets: keep it private. Each table's rows are counted as it is
  exported: if any are missing, the download fails instead of finishing.
- **Restore from backup.** Upload a `database.sql`. It replaces every record and
  signs everyone out, the same staged restore as `pnpm run restore` below. A
  restore point is saved first.

Every download and restore is written to the activity log. **Files in R2
(receipts, logos, attachments) are not in `database.sql`**: copy them with the
`download-files.sh` script `pnpm run backup` writes (below), or turn on
versioning for the bucket.

**From the command line:** take your own backups with the admin endpoints. They need the
`ADMIN_SEED_TOKEN` secret on the Worker (`pnpm exec cf workers secrets update
ADMIN_SEED_TOKEN --type secret_text`) and the same value in your shell:

```sh
ADMIN_SEED_TOKEN=... pnpm run backup --url https://books.example.com [--dest ./backups]
```

This writes `backups/freshbos-<time>/` with:

- `database.sql`: every table's rows (GET/POST `/api/admin/export`). Sign-in
  sessions, one-time links and apps connected to the MCP server (with their
  token signing keys) are left out; those apps connect again after a restore. It contains password hashes, bank
  credentials and Settings secrets (encrypted when `SETTINGS_ENCRYPTION_KEY` is
  set), so keep it private.
- `manifest.json`: row counts per table.

If a table's exported rows don't add up to its row count, the backup stops with
`The backup is incomplete` and writes nothing. Run it again (rows added or
deleted while it ran can cause this too).

- `download-files.sh`: one `npx cf r2 objects get` per file stored in R2
  (receipts, logos, attachments). Run it from that directory, logged in with
  `npx cf auth login`, to copy the files. Without an R2 bucket, files are
  stored in the database and are already inside `database.sql`.

To restore into the same or a new deployment (this replaces ALL its data and
signs everyone out):

```sh
ADMIN_SEED_TOKEN=... pnpm run restore --url https://books.example.com --file backups/freshbos-<time>/database.sql --yes
```

The restore reads the whole file first, and the target checks every table and
column before any rows are sent. The rows are loaded into staging tables
(`POST /api/admin/restore`) and swapped in with one transaction at the end, so
a backup that can't be restored (damaged file, a table or column this version
doesn't have, an interrupted upload) leaves the target exactly as it was.

Then upload any R2 files with `pnpm exec cf r2 objects put <key> --bucket-name <bucket>
--file files/<key>`, keeping the same keys. A new deployment needs the same
`SETTINGS_ENCRYPTION_KEY` (and `FRESHBOS_ENCRYPTION_KEY`, if you used it) to
read encrypted secrets.

R2 objects are durable but not versioned unless you turn that on.

## Local development

```sh
pnpm run dev
```

Runs `cf dev`, which starts `vp dev`: the Worker, the Durable Object and R2
run locally in workerd through the Cloudflare Vite plugin. Local data is in
`.cloudflare/state/` (Wrangler used `.wrangler/state/`, which is no longer
read; `mkdir -p .cloudflare && mv .wrangler/state .cloudflare/state` keeps that
data if `.cloudflare/state/` doesn't exist yet). Set `FRESHBOS_PERSIST_DIR=/some/tmp/dir` to use a throwaway directory
instead.

Only the keys set in `.dev.vars` reach the local Worker: `cloudflare.config.ts`
declares them as secrets in development mode, because the Cloudflare Vite
plugin ignores undeclared keys. `pnpm run preview` runs the production build
with its production config, so it doesn't read `.dev.vars`.
