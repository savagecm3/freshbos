/**
 * Restore a backup made with `pnpm run backup` into a running Freshbos Worker (or `vp dev`).
 *
 *   ADMIN_SEED_TOKEN=... pnpm run restore --file backups/freshbos-<time>/database.sql [--url https://books.example.com] --yes
 *
 * REPLACES every table in the target with the backup's rows (everyone is signed out). Needs the
 * ADMIN_SEED_TOKEN secret on the Worker. The whole file is parsed first, and the target checks
 * every table and column before the rows are uploaded; the live data is swapped in one
 * transaction at the end, so a backup that can't be restored leaves the target unchanged.
 * Files stored in the database (no R2 bucket) are part of the backup. Files in R2: run the
 * backup's download-files.sh, then upload them with
 * `pnpm exec cf r2 objects put <key> --bucket-name <bucket> --file files/<key>` (same keys).
 */
import { readFile } from "node:fs/promises";
import { parseBackupSql, restoreBackup } from "./lib/backup-file";

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function main() {
  const file = arg("file");
  if (!file)
    throw new Error("Usage: pnpm run restore --file <backup>/database.sql [--url <app url>] --yes");
  const token = process.env.ADMIN_SEED_TOKEN?.trim();
  if (!token)
    throw new Error(
      "Set ADMIN_SEED_TOKEN to the admin token configured on the Worker (cf workers secrets / .dev.vars).",
    );
  const base = (arg("url") ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
  if (!process.argv.includes("--yes")) {
    throw new Error(
      `This replaces ALL data at ${base} with ${file}. Run again with --yes to continue.`,
    );
  }
  // Parse everything before touching the target: a damaged file stops here.
  const backup = parseBackupSql(await readFile(file, "utf-8"));
  const post = async (body: unknown) => {
    const res = await fetch(`${base}/api/admin/restore`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 1000);
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? message;
      } catch {
        // Not JSON: keep the raw text.
      }
      throw new Error(`${res.status}: ${message}`);
    }
    return JSON.parse(text);
  };
  const result = await restoreBackup(backup, post, (done, total) =>
    process.stdout.write(`\rUploaded ${done}/${total} rows...`),
  );
  console.log(
    `\nRestore complete: ${result.rows} rows in ${result.tables} tables. Sign in again at ${base}.`,
  );
}

main().catch((err) => {
  console.error(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
