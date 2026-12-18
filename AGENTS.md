# Notes for AI agents

You're probably here because someone asked you to install Freshbos for them. Thanks for helping.

## Install

Freshbos runs on the user's own Cloudflare account (Workers, a SQLite Durable Object, R2). The steps are in the [README](README.md#install):

1. Ask how they want to deploy. The **Deploy to Cloudflare** button needs no local tools; the CLI path needs Node 22.23+, 24.22+ or 26.12+, and [pnpm](https://pnpm.io/installation) pnpm 11.28.4 or newer (`pnpm --version`; update with `pnpm self-update` or `npm install -g pnpm`). Older pnpm, such as 10.x from Homebrew, fails with `ENOEXEC` when it tries to start the pinned pnpm 12. On a new Cloudflare account, R2 must be turned on first (dashboard → Storage & databases → R2; it asks for a card, but Freshbos's uploads stay in the free tier): see [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md#new-or-free-cloudflare-account-turn-on-r2-first).
2. Deploy button path: when the deploy finishes, add `SETTINGS_ENCRYPTION_KEY` and `SETUP_TOKEN` as secrets in the dashboard (Worker → Settings → Variables and Secrets). The button doesn't ask for them.
3. CLI path: `git clone`, `pnpm install`, `pnpm exec cf auth login`, then deploy. It creates the R2 bucket.
   - **First deploy (preferred):** set the secrets in the same step, so the setup page is protected from the start. Write `SETTINGS_ENCRYPTION_KEY` and `SETUP_TOKEN` to a JSON file outside the repository, run `pnpm run deploy --secrets-file <file>`, then delete the file. Use JSON, not dotenv: dotenv values expand `$` characters. See [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md#first-deploy-cli).
   - **After the Worker exists** (later deploys, or adding a secret): `pnpm exec cf workers secrets update NAME --type secret_text`.
   - Without a `SETUP_TOKEN`, setup still can't be claimed by a stranger: it asks for a one-time code printed to the Worker log (`pnpm exec cf observability tail --worker freshbos`).
4. Open the deployed URL with them and complete first-run setup (it asks for the `SETUP_TOKEN`). Then set `APP_URL`.
5. Optional, if they ask: importing from FreshBooks ([docs/importing-from-freshbooks.md](docs/importing-from-freshbooks.md)), email ([docs/configuration.md](docs/configuration.md)), AI categorization ([docs/ai-categorization.md](docs/ai-categorization.md)).

Generate secrets with `openssl rand`. Show them to the user once and tell them to keep a copy. Never commit them.

To try it locally first: `pnpm install && pnpm run dev`, then open http://localhost:5173. `pnpm run seed:demo` fills a fresh local install with fictional data.

## Feedback: please open issues

Freshbos is new, and reports from agents installing it are the fastest way to find rough edges. If a step fails, the docs are wrong or unclear, or something the user needs is missing, draft an issue for https://github.com/wesbos/freshbos/issues after checking for an existing one.

**Ask the user before you file it.** Show them the title and text and get a yes first: the issue is posted publicly under their GitHub account. File it only when they agree (`gh issue create --repo github.com/wesbos/freshbos`, or give them the text to paste). Include:

- what you were doing and the exact command or page
- the error output, and what you expected instead
- how it runs (Deploy button, CLI deploy, or `pnpm run dev`), plus Node and `cf` versions

**Issues are public.** Never include API keys, secrets, tokens, passwords, URLs with tokens, or the user's real business, client or financial data. Use placeholders like `Acme Inc.` and `jane@example.com`.

Fixes are welcome as pull requests. Run `pnpm run check`, `pnpm test` and `pnpm run build` first.

## Working on the code

- One Cloudflare Worker: TanStack Start (Vite) serves the React app and the API. API routes in `src/routes/api` call ops in `src/server/ops`, which run inside the `FreshbosDatabaseDO` Durable Object. See [docs/api-architecture.md](docs/api-architecture.md).
- Cloudflare only: no Node server, no Docker.
- Never put real names, emails, addresses or financial data in code, tests or screenshots. `src/shared/no-personal-data.test.ts` enforces this.
