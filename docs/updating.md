# Updating Freshbos

Freshbos ships as numbered releases (`v0.1.0`, `v0.2.0`, ...) on [GitHub Releases](https://github.com/wesbos/freshbos/releases). Each release lists what changed.

**How you'll know:** owners and admins see a banner in the app when a newer release is out. The Worker checks GitHub at most every 12 hours, sending only the app name. Set the `UPDATE_CHECK` variable to `off` to turn the check off. The running version is shown at the bottom of the sidebar and in `GET /api/health`.

**After v0.1.0, signing in moves to Better Auth** (it adds two-factor authentication and sign-in for MCP apps). Passwords keep working, but everyone is signed out once and signs in again. Personal access tokens and client portal sign-ins are unaffected.

**Database changes are automatic.** Migrations run inside the Durable Object the first time the new version starts. There is nothing to run by hand. Just before they run, Freshbos saves a [restore point](#restore-points). To keep your own copy too, download a backup from **Settings → Backups** first (or `pnpm run backup`, see [deploy-cloudflare.md](deploy-cloudflare.md#backups)).

**Update from the banner.** When the app knows which GitHub repository it was built from, the banner links straight to your copy's open **Update Freshbos** pull request, and to **Actions → Update Freshbos → Run workflow** when there isn't one yet. It finds the repository from the build (GitHub Actions, or the `origin` remote in Workers Builds). If the links don't show, set the `FRESHBOS_REPOSITORY` variable to `your-name/your-repo`. The Worker never holds a GitHub token, so the update itself still happens on GitHub: merge the pull request.

## If you used the Deploy to Cloudflare button

Your copy of the repository has an **Update Freshbos** GitHub Action. Every Monday it brings in the latest release and opens a pull request. Merge it and Workers Builds deploys the update. Run it any time from **Actions → Update Freshbos → Run workflow**.

- If the Action can't open pull requests, it opens an issue with a link instead. To fix that, turn on **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
- If the update conflicts with changes you made, or changes GitHub workflow files, it opens an issue asking you to update by hand:

```sh
git clone <your copy> && cd <your copy>
npm run update:freshbos   # brings in the latest release as one commit; fix any conflicts it lists
git push                  # Workers Builds deploys it
```

## If you deployed with the CLI

```sh
git pull                  # or: npm run update:freshbos, for a copy without this repo's history
pnpm install
pnpm run deploy
```

`npm run update:freshbos` updates to the latest release. To follow every commit on `main` instead, run it with `FRESHBOS_UPSTREAM_BRANCH=main`.

## Restore points

Before the Durable Object runs a new version's migrations, it saves a restore point: a [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) bookmark, with the old and new database versions and the app version. Owners see them in **Settings → Backups**.

- **Restore** puts the whole database back to that moment (anything entered since is lost) and restarts it. It asks for your password again, and your two-factor code (or a backup code) if it's on.
- **Undo the last restore** goes back to the moment just before the restore.
- Cloudflare keeps 30 days of history, so older restore points can't be restored.
- They cover the database only. Files in R2 aren't touched by migrations, and aren't rolled back.
- Point-in-time recovery isn't available in local development, so no restore points are saved there.

**Going back to an older version takes two steps, in this order:**

1. Roll the Worker back to the version before the update: Cloudflare dashboard → **Workers & Pages** → your Worker → **Deployments**, pick the earlier deployment, **Rollback**. Cloudflare's rollback docs warn that older code can fail on data whose structure changed, which is what a migration does, so:
2. Restore the database to the restore point saved before that update (**Settings → Backups**).

The other way round, the newer version still running would see the older database and update it again.

## If an update fails

Each migration runs in its own transaction, so a migration that throws undoes itself. But when an update brings several migrations and a later one throws, the earlier ones stay applied, and the database can't start. Freshbos then runs in **recovery mode**: the app shows "couldn't start after an update", and every API request answers `503` with `"recovery": true`.

1. Open `https://<your site>/recovery`. Enter your `SETUP_TOKEN` secret or, if you didn't set one, the one-time code printed in the Worker log (dashboard → your Worker → **Logs**, or `pnpm exec cf observability tail --worker <worker name>`).
2. It shows the error and the restore point saved just before this update (the first one, even if the object restarted in recovery mode since). If this update saved none, it says so: it never offers an earlier update's restore point, which would undo more than this update. Then roll back (step 3) and restore a backup file if you need to. Click **Restore the database to before the update**. The database goes back to that moment and restarts. So that the same version doesn't run the update again, a small marker in the R2 bucket (`_freshbos/migration-hold.json`) holds it back: the site stays in recovery mode, showing that the database was restored.
3. Roll the Worker back to the version before the update (dashboard → **Deployments**). The older version starts on the restored database. A different version (the rollback, or a later fixed release) ignores the marker.
4. Please [open an issue](https://github.com/wesbos/freshbos/issues) with the error, without any of your data.

When an update's migrations have all run, its restore point is marked completed. If start-up fails later with the database up to date (no migrations pending), it isn't a failed update: `/recovery` shows the error but offers no restore point, since restoring wouldn't fix it. If it started after a deploy, roll the Worker back to the previous version (dashboard → **Deployments**) and [open an issue](https://github.com/wesbos/freshbos/issues) with the error. Earlier restore points are still in **Settings → Backups** once the site starts again.

Without an R2 bucket there's no marker: the restore happens when the database next restarts, so roll the Worker back straight after. **Try the update again instead** (shown after a restore) removes the marker and restarts.

## Moving from Wrangler to the cf CLI (one time)

Freshbos now uses the [`cf` CLI](https://developers.cloudflare.com/cf/) and `cloudflare.config.ts` instead of Wrangler and `wrangler.jsonc`. Your data, uploaded files and secrets stay where they are: `cf deploy` updates the same Worker, Durable Object and R2 bucket.

- **Your `wrangler.jsonc` differs from the original** (you renamed the Worker or the R2 bucket, removed the bucket, added `vars`, or the Deploy button wrote the names you picked into it): the update reports a conflict in `wrangler.jsonc`. Make the same changes in `cloudflare.config.ts`, above all the `FILES` bucket `name` and the Worker `name`. Otherwise the next deploy uses a new, empty bucket, and a CLI deploy also goes to a new Worker (Workers Builds always deploys to the Worker it's connected to). Then `git rm wrangler.jsonc` and commit.
- **The update lists no conflicting files** (it prints `patch does not apply`, or the Action's issue has an empty list): this happens in Deploy button copies whose `wrangler.jsonc` differs from the original, and the update brought in nothing. To apply it:
  1. Undo the attempt with `git reset --hard`, or with `git revert <commit>` if you already committed it.
  2. Keep a copy of your `wrangler.jsonc` (`cp wrangler.jsonc ../my-wrangler.jsonc`). Then put the original back and commit it. `<old>` is the first commit in the update's `Applying Freshbos changes <old>..<new>` line: `curl -fsSL https://github.com/wesbos/freshbos/raw/<old>/wrangler.jsonc -o wrangler.jsonc && git commit -am "Restore the original wrangler.jsonc"`.
  3. Run `npm run update:freshbos` again. It applies now.
  4. Copy your names from `../my-wrangler.jsonc` into `cloudflare.config.ts` as described above, then commit and push.
- **Deploy button copies:** this update changes GitHub workflow files, so the Update Freshbos Action asks you to update by hand once (see above). Workers Builds keeps the commands it was set up with. The build and deploy defaults (`npm run build`, `npm run deploy`) now run `cf`; the preview command for other branches (`npx wrangler preview` by default) doesn't, so change it to `npx cf previews deploy` under the Worker → **Settings → Build**. While you're there, set the build and deploy commands to `npx cf build` and `npx cf deploy --prebuilt`, as in a new copy, so deploys don't build twice.
- **CLI deploys:** `cf` has its own login. Run `pnpm exec cf auth login` once before `pnpm run deploy`.
- **pnpm:** Freshbos now uses pnpm instead of npm. [Install pnpm](https://pnpm.io/installation) (on Node 22 and 24, `corepack enable` does it), then run `pnpm install`. Workers Builds picks pnpm up from `pnpm-lock.yaml`.
- **Local development:** local data moves from `.wrangler/state/` to `.cloudflare/state/`. To keep it, run `mkdir -p .cloudflare && mv .wrangler/state .cloudflare/state` before the first `pnpm run dev`.
