// Cloudflare config for Freshbos, read by the `cf` CLI and the Cloudflare Vite plugin.
// See README.md and docs/deploy-cloudflare.md.
//
// One Worker serves everything: the web app (TanStack Start) and the API (Start server routes
// under src/routes/api). Data lives in a single SQLite-backed Durable Object (FreshbosDatabaseDO),
// so one deployment = one business. Uploaded files (receipts, logos, attachments) go to the R2
// bucket below. `cf deploy` creates it when it doesn't exist yet.
//
// Plain settings are `bindings.text()` entries in `env`. Secrets never go in this file: set them
// with `pnpm exec cf workers secrets update NAME --type secret_text` (and in .dev.vars for local dev, see
// .dev.vars.example). They aren't declared with `bindings.secret()`, which marks a secret the
// Worker requires, because every one is optional.
// Every variable is optional and validated on the first request (src/server/runtime/env.ts):
//   APP_URL                   public URL, e.g. https://books.example.com (links in emails, Stripe redirects,
//                             the FreshBooks import's redirect URI)
//   ALLOWED_ORIGINS           extra origins allowed to call the API with credentials (comma separated)
//   ENVIRONMENT               "development" locally (relaxes origin checks, shows error details). `cf dev`
//                             sets it; builds use "production"
//   EMAIL_PROVIDER            smtp | cloudflare | resend | postmark (default smtp; SMTP uses cloudflare:sockets,
//                             cloudflare uses the EMAIL binding below)
//   EMAIL_FROM                sender address (defaults to the business email in Settings)
//   APP_EVENTS_RETENTION_DAYS days to keep the activity log (default 365, 0 = forever; financial
//                             audit entries are kept at least 7 years)
// Secrets:
//   SETTINGS_ENCRYPTION_KEY   32+ chars; encrypts secrets saved in Settings, bank credentials and the
//                             FreshBooks import's secret and tokens (required to connect FreshBooks)
//   EMAIL_API_KEY             Resend API key or Postmark server token
//   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM  (or set SMTP in Settings → Email)
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET   online payments (webhook: /api/webhooks/stripe). Both are
//                             required, then switch Stripe on in Settings → Payments
//   PLAID_CLIENT_ID, PLAID_SECRET   Plaid bank feeds (or set them in Settings → Payments)
//   FRESHBOS_ENCRYPTION_KEY   optional, 32+ chars; older separate key for bank credentials. Bank credentials
//                             use SETTINGS_ENCRYPTION_KEY when it is unset; one of the two is required for
//                             live bank connections
// More vars:
//   PLAID_ENV                 sandbox (default) or production
//   PLAID_COUNTRY_CODES       Plaid Link countries, e.g. US,CA (default: the business country)
//   SIMPLEFIN_ALLOWED_HOSTS   hosts SimpleFIN access URLs may use (default simplefin.org,*.simplefin.org)
//   RECEIPTS_EMAIL            the address receipts are emailed to through Email Routing, e.g.
//                             receipts@books.example.com; mail to other addresses is refused (docs/receipts.md)
//   SETUP_TOKEN               12+ chars; the setup wizard and the /recovery page ask for it (otherwise for a
//                             one-time code in the log)
//   FRESHBOS_REPOSITORY       your copy's GitHub repository, e.g. jane/freshbos, so the update banner links to its
//                             Update Freshbos pull request (found from the build when unset)
//   ADMIN_SEED_TOKEN          16+ chars; enables /api/admin/* (seeding a FreshBooks import). 404 when unset.
//
// Receipts emailed in: the Worker's `email()` handler (src/server.ts) needs no binding. Route an
// address to this Worker in Email Routing (dashboard → Email → Email Routing → Routing rules →
// "Send to a Worker"); see docs/receipts.md.
//
// Worker source maps (Wrangler's `upload_source_maps`) are enabled in vite.config.ts: `cf deploy`
// uploads the maps that are in the build output.
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/server" with { type: "cf-worker" };

// Under `cf dev` / `vp dev` the Cloudflare Vite plugin only passes declared `bindings.secret()` values
// from .dev.vars to the Worker (Wrangler passed every key). Declaring each key the file sets keeps
// .dev.vars working as documented, including overriding ENVIRONMENT. Typed as `{}` so these
// development-only keys stay out of the generated types (src/server/runtime/env.ts types them).
function localDevVars(mode: string | undefined): {} {
  if (mode !== "development") return {};
  const file = [`.dev.vars.${mode}`, ".dev.vars"].find((name) => existsSync(name));
  if (!file) return {};
  return Object.fromEntries(
    Object.keys(parseEnv(readFileSync(file, "utf-8"))).map((name) => [name, bindings.secret()]),
  );
}

export default defineConfig((ctx) => ({
  worker: {
    name: "freshbos",
    // Custom TanStack Start server entry: it also exports the Durable Object class.
    entrypoint,
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
    },
    env: {
      // `cf dev` runs in development mode without needing a .dev.vars.
      ENVIRONMENT: bindings.text(ctx.mode === "development" ? "development" : "production"),
      FILES: bindings.r2({
        name: "freshbos-receipts",
      }),
      // Cloudflare Email Service (Settings → Email → "Cloudflare Email Service", or EMAIL_PROVIDER=cloudflare).
      // Unused unless that provider is chosen. Sending to any recipient needs the Workers Paid plan and a
      // From domain onboarded under Email Service → Email Sending. `pnpm run dev` simulates it (logs only).
      EMAIL: bindings.sendEmail(),
      // Workers AI (Settings → AI → "Cloudflare Workers AI"): decision models such as Cloudflare's Clef
      // categorize expenses, and a vision model reads receipts, with no API key. Unused unless that
      // provider is chosen.
      AI: bindings.ai(),
      ...localDevVars(ctx.mode),
    },
    exports: {
      // Replaces Wrangler's `migrations: [{ tag: "v1", new_sqlite_classes: ["FreshbosDatabaseDO"] }]`.
      // src/server/rpc.ts reaches it through `exports` rather than a binding: a binding has to name its
      // Worker, and Workers Builds deploys under the name chosen in the Deploy to Cloudflare setup page.
      FreshbosDatabaseDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
}));
