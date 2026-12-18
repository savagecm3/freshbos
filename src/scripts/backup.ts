/**
 * Back up a running Freshbos Worker (or `vp dev`): every database table, plus a script that
 * downloads the uploaded files from R2.
 *
 *   ADMIN_SEED_TOKEN=... pnpm run backup [--url https://books.example.com] [--dest ./backups]
 *
 * Needs the ADMIN_SEED_TOKEN secret on the Worker (the /api/admin/* endpoints don't exist without
 * it). The URL defaults to APP_URL, then http://localhost:5173. Writes
 * `<dest>/freshbos-<timestamp>/`:
 *   - database.sql       every table's rows (sign-in sessions and one-time tokens are left out)
 *   - manifest.json      table row counts and the time of the export
 *   - download-files.sh  `cf r2 objects get` for each file stored in R2 (receipts, logos,
 *                        attachments). Without an R2 bucket, files live in the database and
 *                        are part of database.sql.
 *
 * The database file holds password hashes, bank credentials and Settings secrets (encrypted when
 * SETTINGS_ENCRYPTION_KEY is set): keep backups private. Restore with `pnpm run restore`.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildBackupSql } from "./lib/backup-file";
import type { ExportApi } from "./lib/backup-file";

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function bucketName(): Promise<string> {
  try {
    const text = await readFile(path.resolve("cloudflare.config.ts"), "utf-8");
    return text.match(/bindings\.r2\(\s*\{\s*name:\s*"([^"]+)"/)?.[1] ?? "freshbos-receipts";
  } catch {
    return "freshbos-receipts";
  }
}

async function main() {
  const token = process.env.ADMIN_SEED_TOKEN?.trim();
  if (!token)
    throw new Error(
      "Set ADMIN_SEED_TOKEN to the admin token configured on the Worker (cf workers secrets / .dev.vars).",
    );
  const base = (arg("url") ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
  const destRoot = path.resolve(arg("dest") ?? process.env.FRESHBOS_BACKUP_DIR ?? "./backups");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const call = async (method: "GET" | "POST", body?: unknown) => {
    const res = await fetch(`${base}/api/admin/export`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`${method} /api/admin/export failed (${res.status}): ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };

  const backup = await buildBackupSql(
    {
      list: () => call("GET"),
      page: (table, afterRowid) =>
        call("POST", { table, afterRowid, limit: 1000 }) as ReturnType<ExportApi["page"]>,
    },
    { source: base, onProgress: (rows) => process.stdout.write(`\rExported ${rows} rows...`) },
  );
  const fileKeys = backup.r2FileKeys;
  const listing = { exportedAt: backup.exportedAt, tables: backup.tables };

  const dir = path.join(destRoot, `freshbos-${listing.exportedAt.replaceAll(/[:.]/g, "-")}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, "database.sql"), backup.sql, { mode: 0o600 });
  await writeFile(
    path.join(dir, "manifest.json"),
    `${JSON.stringify({ source: base, ...listing, files: fileKeys.length, databaseFiles: backup.databaseFiles }, null, 2)}\n`,
  );
  const bucket = await bucketName();
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const script = [
    "#!/bin/sh",
    `# Downloads the ${fileKeys.length} stored files from the R2 bucket "${bucket}" into ./files.`,
    "# Run from this directory, logged in to the same Cloudflare account (npx cf auth login).",
    "set -e",
    ...fileKeys.map(
      (key) =>
        `mkdir -p "files/$(dirname ${quote(key)})" && npx cf r2 objects get ${quote(key)} --bucket-name ${quote(bucket)} > ${quote(`files/${key}`)}`,
    ),
  ].join("\n");
  await writeFile(path.join(dir, "download-files.sh"), `${script}\n`);
  await chmod(path.join(dir, "download-files.sh"), 0o755);
  console.log(
    `\nBackup written to ${dir} (${backup.rows} rows in ${listing.tables.length} tables, ${fileKeys.length} files listed in download-files.sh${backup.databaseFiles ? `, ${backup.databaseFiles} files stored in the database and included in database.sql` : ""}).`,
  );
}

main().catch((err) => {
  console.error(`Backup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
