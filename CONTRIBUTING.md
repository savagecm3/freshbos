# Contributing to Freshbos

Thanks for helping. Bug reports, fixes and features are all welcome.

## Getting started

```sh
pnpm install
pnpm run dev       # cf dev: app + API + Durable Object in workerd on :5173
```

You need Node.js 22.23+, 24.22+ or 26.12+ (what the `cf` CLI supports; see
`.nvmrc`). Use pnpm: the repository has only a `pnpm-lock.yaml`, and
`packageManager` in `package.json` pins the pnpm version. Your global pnpm must be 11.28.4 or newer to start the pinned
version; older ones (10.x) fail with `ENOEXEC`. Run `pnpm self-update`, or as
a one-off `sh ~/Library/pnpm/.tools/pnpm/12.29.0/bin/pnpm install`. The toolchain is
[Vite+](https://viteplus.dev): the scripts run its `vp` CLI from
`node_modules`, so installing `vp` globally is optional. Cloudflare tooling is
the `cf` CLI (`pnpm exec cf`) with `cloudflare.config.ts`; there is no Wrangler
config.

Code is formatted with `pnpm run fmt` (oxfmt) and checked with `pnpm run check`
(format, lint and types). `pnpm install` generates the Worker types and sets up
a pre-commit hook that runs `vp check --fix` on staged files. To skip it,
commit with `--no-verify` or set `VP_GIT_HOOKS=0`. The hook is set through
`core.hooksPath`, so hooks in `.git/hooks` no longer run.

GitHub's blame view skips the commit that formatted the codebase
(`.git-blame-ignore-revs`). To skip it locally too, run
`git config blame.ignoreRevsFile .git-blame-ignore-revs`.

Freshbos runs only on Cloudflare Workers. Code under `src/server`,
`src/routes` and `src/db` (except tests and `src/db/node-sqlite.ts`) must work
in the Workers runtime: no `fs`, `net`, `process.env` or native modules.
Configuration comes from the Worker env (`src/server/runtime/env.ts`). The
Node-only command-line tools live in `src/scripts` and read `.env` through
`src/scripts/lib/config.ts`.

New API endpoints are TanStack Start server routes that call an op in the
database Durable Object. Follow [docs/api-architecture.md](docs/api-architecture.md).

Schema changes go in `src/db/migrations.ts` (a new versioned migration), plus
`src/db/schema-sql.ts` and `src/db/schema.ts`; `migrations.test.ts` checks that
they stay in sync. The Durable Object applies migrations on first use.

## Demo data and smoke test

To try the app with data in it, fill an empty install with fictional demo
data (a business, clients, a year of invoices, payments, estimates, expenses, a
project with time entries and a team invite). It uses the public API only and
refuses to run on an install that is already set up:

```sh
FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev   # a throwaway, empty database
pnpm run seed:demo http://localhost:5173         # prints the demo login
```

Set `SEED_DEMO_PASSWORD` to choose the demo password, and `SETUP_TOKEN` if the
install asks for one. The README screenshots are taken from that data.

`pnpm run smoke http://localhost:5173` runs an end-to-end smoke test against
a running instance with an empty database (`FRESHBOS_PERSIST_DIR=/tmp/fb pnpm
run dev` gives you a throwaway one). CI (`.github/workflows/ci.yml`) runs
`pnpm run check` (Worker types, then `vp check`), tests, the build,
`cf deploy --dry-run --prebuilt` and the smoke test against both `cf dev` and
`vp preview`.

Worker types are generated from `cloudflare.config.ts` into
`.cloudflare/types/` (git-ignored). `pnpm run check` and `pnpm run dev`
regenerate them; after changing bindings you can also run
`pnpm run cf-typegen`.

## Tests

Tests use [Vitest](https://vitest.dev) through `vp test` and live next to the
code as `*.test.ts` (configured in `vite.config.ts`). `pnpm test` must pass on
a fresh clone: a test may not need a running server, network access, a
FreshBooks account or your local database. Create what a test needs in an
in-memory SQLite database, with neutral fixtures (`owner@example.com`,
generated IDs).

`src/shared/no-personal-data.test.ts` scans every tracked file and fails on
real people's or businesses' names, FreshBooks account IDs, and email
addresses outside `example.com` / `example.org`. Its denylist is stored as
hashes; the file explains how to add a term.

## Before opening a pull request

- `pnpm run check`, `pnpm test` and `pnpm run build` all pass, and
  `pnpm run smoke` passes against `pnpm run dev` with an empty database.
- Each pull request makes one logical change. Mention the issue it fixes
  (`Fixes #123`).
- New pages and features must work on an empty database, with no FreshBooks
  import and no optional services configured.
- Never hardcode a locale, currency, timezone or tax rate. Read them from the
  business profile.
- Never commit real data: no customer names, emails, addresses, tax numbers or
  amounts in code, fixtures or screenshots. Use neutral placeholders such as
  `Acme Inc.` and `jane@example.com`.
- For screenshots, start from an empty install and run `pnpm run seed:demo`
  (see the README's Development section): it fills the app with fictional data.
- A feature that needs an external service (email, Stripe, Plaid) must say
  clearly when that service is not configured. It must never fake success.

## Reporting security issues

Do not open a public issue for vulnerabilities. Use GitHub's "Report a
vulnerability" (private security advisory) on the repository instead.
