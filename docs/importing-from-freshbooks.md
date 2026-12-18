# Importing from FreshBooks

Freshbos can copy your data from a FreshBooks account into your own install.
The import only reads from FreshBooks: nothing there is changed or deleted.

There are two ways to do it:

- **In the app** (recommended): Settings → Import from FreshBooks. It runs on
  your deployed Worker, in the background, and shows its progress.
- **From the command line** (advanced/offline): export a snapshot to disk on
  your computer, import it into a local SQLite file, then load that into the
  Worker. See [the command-line import](#command-line-import-advancedoffline)
  below.

Both use the same importers, so they produce the same records.

To see which FreshBooks features Freshbos has, and which are still missing, see
[FreshBooks feature parity](freshbooks-parity.md).

## What gets imported

- Clients and their contacts
- Invoices with their lines and payment options
- Estimates
- Payments and credit notes (Overpayment credits stay linked to the invoice they came from)
- Expenses, expense categories, and **receipts** (downloaded into your R2 bucket)
- Recurring expenses (FreshBooks expense profiles), Paused until you turn them on
  ([docs/recurring-expenses.md](recurring-expenses.md))
- Items, services and service rates, and taxes
- Projects, tasks and time entries
- Bills, bill payments and vendors
- Other income
- The chart of accounts and journal entry details
- FreshBooks reports (invoice details, manual journal entries, payments collected, profit and loss,
  tax summary, trial balance), kept for reference
- Your business details and logo, used only to fill settings that are still
  empty in Freshbos

Every record keeps its raw FreshBooks JSON in the `source_records` table.
Passwords, payment gateway credentials and email settings are never imported.

## Before you start

- You must be the **owner or an admin** of your Freshbos install.
- Set the `SETTINGS_ENCRYPTION_KEY` secret on your Worker (32+ characters):

  ```sh
  openssl rand -base64 32 | pnpm exec cf workers secrets update SETTINGS_ENCRYPTION_KEY --type secret_text
  ```

  Freshbos stores your FreshBooks client secret and OAuth tokens encrypted with
  this key. A production install refuses to store them without it. (A local
  install with `ENVIRONMENT=development` stores them unencrypted and says so.)

- If you set `APP_URL`, it decides the redirect URI below. Otherwise the
  address you opened Freshbos at is used.

## 1. Create a FreshBooks app

FreshBooks only lets registered apps read your data, so you create an app in
your own FreshBooks account. Freshbos never sees your FreshBooks password.

1. Open Settings → Import from FreshBooks in Freshbos. Step 1 shows the
   **redirect URI** to register, for example
   `https://books.example.com/api/import/freshbooks/callback`. Copy it.
2. Sign in to FreshBooks and open the developer page:
   <https://my.freshbooks.com/#/developer>. Create an app. Any name works, for
   example "Freshbos import".
3. Add the redirect URI from step 1, exactly as shown.
4. Copy the app's **Client ID** and **Client Secret**.

FreshBooks' own documentation on apps and OAuth:
<https://www.freshbooks.com/api/authentication>.

### FreshBooks needs an https redirect URI

FreshBooks only accepts redirect URIs that start with `https://`. A deployed
Worker (`https://freshbos.<your-subdomain>.workers.dev` or your own domain) is
fine.

For a local install (`pnpm run dev`, which is http), open Freshbos through an
https tunnel, for example with
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/):

```sh
cloudflared tunnel --url http://localhost:5173
```

Open the `https://….trycloudflare.com` address it prints, sign in there, and
register that address's redirect URI in your FreshBooks app (or set `APP_URL`
to it in `.dev.vars`). The address changes each time the quick tunnel starts.

## 2. Connect

In step 2, paste the Client ID and Client Secret and click **Connect
FreshBooks**. FreshBooks asks you to sign in and approve read-only access, then
sends you back to Freshbos.

Behind the scenes:

- Freshbos creates a random `state` for this attempt. It is stored hashed,
  belongs to your browser session, expires after 10 minutes and can be used
  only once, so a forged or replayed callback is rejected.
- On the way back, Freshbos exchanges the code for tokens, stores them
  encrypted, and reads `/auth/api/v1/users/me` to find your FreshBooks account
  ID, business ID and business UUID.
- The client secret and tokens are never sent back to the browser.

## 3. Choose the business

If your FreshBooks login belongs to several businesses, pick the one to
import. Freshbos shows each business's name, account ID, business ID and UUID.
With only one business, it is selected for you.

## 4. Import

Click **Start import**. The import runs in the background on your Worker, so
you can leave the page and come back. The page shows the current step, each
resource's pages and counts, downloaded receipts, and any messages.

How it works: a long import needs thousands of FreshBooks API calls, more than
one request may make. The import is a job in the database Durable Object. Each
[Durable Object alarm](https://developers.cloudflare.com/durable-objects/api/alarms/)
imports one page of one resource (or a few receipts), saves its position, and
schedules the next alarm. So:

- When FreshBooks rate-limits the import (HTTP 429), it waits for the time
  FreshBooks asks for (`Retry-After`) and continues. Server errors and network
  problems are retried with increasing waits.
- The access token is refreshed automatically before it expires.
- A restart or redeploy doesn't lose the import: it continues where it was.
- After eight failed attempts in a row it stops. **Retry from where it
  stopped** resumes it from the same page.
- **Cancel import** stops it. Records imported so far stay.
- A resource FreshBooks refuses (for example because the app lacks a scope,
  or the endpoint doesn't exist for your account) is skipped and listed in the
  messages; the rest of the import continues.

## Re-running the import

You can run the import again at any time, for example to pick up records
created in FreshBooks since the last run. A re-run never creates duplicates:
every record is matched on its FreshBooks ID.

- By default, records that were already imported are **left as they are**, so
  edits you made to them in Freshbos are kept. Only new records are added.
- Tick **Overwrite records imported earlier with FreshBooks' current copy** to
  replace previously imported records with what is in FreshBooks now.

In both modes, records you created in Freshbos are never changed or deleted.
If a FreshBooks record happens to have the same ID as a record you created in
Freshbos, that FreshBooks record is not imported and the import lists it in
its messages.

Receipts that were already downloaded are not downloaded again.

## Disconnecting

Click **Disconnect** in step 2. Freshbos deletes the stored client secret and
tokens and cancels a running import. Everything that was imported stays.

You can also remove the app in FreshBooks' developer page, which revokes its
access.

## Trying the import without a FreshBooks account (development)

`scripts/mock-freshbooks.mjs` is a small fake FreshBooks API with fictional
data: an OAuth consent page, the token endpoint, users/me with two businesses,
paged clients and invoices (with one rate limit), a payment and an expense with
a receipt. Point the in-app import at it with `FRESHBOOKS_API_BASE_URL`, which
is honoured only when `ENVIRONMENT=development` (production always talks to
FreshBooks):

```sh
node scripts/mock-freshbooks.mjs 5390
# .dev.vars: ENVIRONMENT=development and FRESHBOOKS_API_BASE_URL=http://localhost:5390
pnpm run dev
```

In Settings → Import from FreshBooks, use Client ID `mock-client-id` and
Client Secret `mock-client-secret`, click **Connect FreshBooks**, then
**Authorize** on the mock's page. Pick a business and start the import.

## Command-line import (advanced/offline)

The command-line tools export a FreshBooks snapshot to disk and import it into
a local SQLite file, which you then load into a fresh Worker. Use them when
you want a local copy of the raw FreshBooks data, or to prepare a database
offline. They need a development checkout (`pnpm install`) and read `.env` (copy
`.env.example`). The local Worker doesn't read `.env`: `pnpm run dev` only
passes the keys set in `.dev.vars` to it.

1. Create a FreshBooks app as above, with any https redirect URI you control
   (nothing needs to listen there: you copy the code from the address bar).
2. Put `FRESHBOOKS_CLIENT_ID`, `FRESHBOOKS_CLIENT_SECRET` and
   `FRESHBOOKS_REDIRECT_URI` in `.env`.
3. Authorize, and save the token under `data/`:

   ```sh
   pnpm run freshbooks:auth-url            # open the printed URL and approve
   pnpm run freshbooks:token --code=CODE   # exchange the code from the redirect
   ```

4. Export a read-only snapshot, download attached files, import, and validate.
   The account and business IDs are discovered automatically. When the login
   has several businesses, the export lists them and asks you to set
   `FRESHBOOKS_BUSINESS_ID`.

   ```sh
   pnpm run freshbooks:export      # add --only=clients,invoices for a subset
   pnpm run freshbooks:files
   pnpm run freshbooks:import      # add --mode=refresh to overwrite earlier imports
   pnpm run freshbooks:validate
   ```

   The export refreshes an expired token and retries rate-limited requests by
   itself.

5. Load the result into your Worker. Set the same `ADMIN_SEED_TOKEN` on the
   Worker (`pnpm exec cf workers secrets update ADMIN_SEED_TOKEN --type secret_text`)
   and in `.env`, deploy,
   then:

   ```sh
   pnpm run cf:export-seed --seed-url https://freshbos.<your-subdomain>.workers.dev
   ```

   Seed a fresh deployment, before running the setup wizard. Imported users
   have no Freshbos password, so the wizard then asks for a one-time setup
   code that the Worker prints to its log (`pnpm exec cf observability tail
   --worker freshbos`, then reload the page). Enter the owner's email from the
   import to claim that account. Afterwards remove the seed token so the
   seeding endpoints disappear: `pnpm exec cf workers secrets delete
   ADMIN_SEED_TOKEN`.

Snapshots under `data/` contain your private financial data: never commit
them.
