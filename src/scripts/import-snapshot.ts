import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { createDatabase } from "../db/client";
import { isRecord, resolveImportIdentity, money, stringOrNull } from "../importers/context";
import type { DownloadedFileManifestEntry, ImportContext } from "../importers/context";
import {
  cleanupStaleRows,
  findLogoSrc,
  importBusinessSettings,
  importLogoFile,
  importRecordBatch,
  linkTimeEntriesToInvoices,
  recordSourceExport,
} from "../importers/records";
import { resolveStoredFilePath } from "./lib/stored-files";
import { getConfig } from "./lib/config";
import type { SnapshotManifest } from "../shared/types";

/**
 * The advanced/offline import path: imports a FreshBooks snapshot exported with
 * `pnpm run freshbooks:export` into a local SQLite file. Most people should use
 * Settings → Import from FreshBooks in the app instead (docs/importing-from-freshbooks.md).
 * Both use the same importers (src/importers).
 */
const USAGE = `Usage: pnpm run freshbooks:import [--snapshot=<dir>] [--business=<id>] [--mode=merge|refresh] [--no-backup]

  --mode=merge    (default) Add records that are new in FreshBooks. Records that were
                  imported before are left alone, so edits made in Freshbos are kept.
  --mode=refresh  Overwrite previously imported records with the FreshBooks copy.
                  Records created in Freshbos are never touched in either mode.
  --business=<id> FreshBooks business id to import when the account has several.
  --no-backup     Skip the automatic database backup taken before importing.`;

const argValue = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length);
if (process.argv.includes("--help")) {
  console.log(USAGE);
  process.exit(0);
}
const mode = argValue("mode") ?? "merge";
if (mode !== "merge" && mode !== "refresh") {
  console.error(`Unknown --mode=${mode}.\n\n${USAGE}`);
  process.exit(1);
}

const config = await getConfig();
const snapshotDir = await resolveSnapshotDir(config.importDir);
const manifest = JSON.parse(
  await readFile(path.join(snapshotDir, "manifest.json"), "utf-8"),
) as SnapshotManifest;
const downloadedFiles = await loadDownloadedFilesManifest(config.importDir);
const { sqlite } = createDatabase(config.databaseUrl);
const now = new Date().toISOString();

if (!process.argv.includes("--no-backup")) {
  await backupDatabase();
}

const identity = resolveImportIdentity(await loadRecordsFor("users"), {
  businessId: argValue("business") ?? manifest.businessId ?? null,
  accountId: manifest.accountId ?? null,
  baseCurrency: await inferBaseCurrency(),
});
console.log(
  `Importing FreshBooks business ${identity.businessSourceId} (${mode} mode)${identity.baseCurrency ? `, base currency ${identity.baseCurrency}` : ""}`,
);

const ctx: ImportContext = {
  sqlite,
  importedAt: now,
  downloadedFiles,
  // Manifest entries only count when the downloaded file is still on disk.
  hasStoredFile: (entry) => existsSync(resolveStoredFilePath(config.importDir, entry.localPath)),
  identity,
};

cleanupStaleRows(sqlite);
recordSourceExport(sqlite, manifest);

let imported = 0;
let skippedExisting = 0;
for (const entry of manifest.entries.filter((item) => item.status === "ok")) {
  const records = await loadEndpointRecords(snapshotDir, entry.files);
  const result = importRecordBatch(ctx, { exportId: manifest.id, mode }, entry.endpointId, records);
  imported += result.imported;
  skippedExisting += result.skipped;
  if (result.conflicts.length) {
    console.warn(
      `${entry.endpointId}: ${result.conflicts.length} record(s) not imported because records created in Freshbos use the same id (${result.conflicts.slice(0, 10).join(", ")}${result.conflicts.length > 10 ? ", …" : ""}).`,
    );
  }
}

linkTimeEntriesToInvoices(sqlite);
const logoFileSourceId = importLogoFile(ctx, findLogoSrc(await loadRecordsFor("invoices")));
importBusinessSettings(sqlite, identity, logoFileSourceId);

sqlite.close();
console.log(
  `Imported ${imported} records from ${snapshotDir}` +
    (skippedExisting
      ? ` (${skippedExisting} previously imported records left unchanged; use --mode=refresh to overwrite them)`
      : ""),
);

async function backupDatabase() {
  const dbPath = config.databaseUrl.replace(/^file:/, "");
  if (dbPath === ":memory:" || !existsSync(dbPath)) return;
  const backupDir = path.join(path.dirname(path.resolve(dbPath)), "backups");
  await mkdir(backupDir, { recursive: true });
  const dest = path.join(backupDir, `pre-import-${now.replaceAll(/[:.]/g, "-")}.sqlite`);
  await sqlite.backup(dest);
  console.log(`Backed up the database to ${dest}`);
}

async function loadRecordsFor(endpointId: string): Promise<unknown[]> {
  const entry = manifest.entries.find(
    (item) => item.endpointId === endpointId && item.status === "ok",
  );
  if (!entry) return [];
  return loadEndpointRecords(snapshotDir, entry.files);
}

/** FreshBooks' users/me does not always carry a base currency, so fall back to the most used invoice currency. */
async function inferBaseCurrency(): Promise<string | null> {
  const counts = new Map<string, number>();
  for (const raw of await loadRecordsFor("invoices")) {
    if (!isRecord(raw)) continue;
    const code = stringOrNull(raw.currency_code) ?? money(raw.amount).code;
    if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

async function loadDownloadedFilesManifest(
  importDir: string,
): Promise<Record<string, DownloadedFileManifestEntry>> {
  const manifestPath = path.join(importDir, "files", "downloaded-manifest.json");
  if (!existsSync(manifestPath)) return {};
  try {
    const raw = JSON.parse(await readFile(manifestPath, "utf-8")) as unknown;
    if (isRecord(raw)) {
      if (isRecord(raw.files)) {
        return raw.files as Record<string, DownloadedFileManifestEntry>;
      }
      return raw as Record<string, DownloadedFileManifestEntry>;
    }
    return {};
  } catch {
    return {};
  }
}

async function loadEndpointRecords(snapshotDirPath: string, files: string[]): Promise<unknown[]> {
  const recordsFile = files.find((file) => file.endsWith("records.json"));
  if (recordsFile) {
    const fullPath = path.join(snapshotDirPath, recordsFile);
    if (existsSync(fullPath)) {
      return JSON.parse(await readFile(fullPath, "utf-8")) as unknown[];
    }
  }

  const pageFiles = files.filter((file) => path.basename(file).startsWith("page-")).sort();
  const collected: unknown[] = [];
  for (const pageFile of pageFiles) {
    const fullPath = path.join(snapshotDirPath, pageFile);
    if (!existsSync(fullPath)) continue;
    const pageJson = JSON.parse(await readFile(fullPath, "utf-8")) as unknown;
    if (Array.isArray(pageJson)) {
      collected.push(...pageJson);
    } else if (isRecord(pageJson) && isRecord(pageJson.response)) {
      const resp = pageJson.response;
      const result = isRecord(resp.result) ? resp.result : resp;
      for (const value of Object.values(result)) {
        if (Array.isArray(value)) {
          collected.push(...value);
          break;
        }
      }
    }
  }
  return collected;
}

async function resolveSnapshotDir(importDir: string): Promise<string> {
  const explicit = process.argv
    .find((arg) => arg.startsWith("--snapshot="))
    ?.slice("--snapshot=".length);
  if (explicit) return explicit;

  const rawDir = path.join(importDir, "raw");
  const entries = existsSync(rawDir) ? await readdir(rawDir, { withFileTypes: true }) : [];
  const latest = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .at(-1);

  if (!latest) {
    console.error(
      `No snapshots found in ${rawDir}. Run \`pnpm run freshbooks:export\` first, or pass --snapshot=<dir>.`,
    );
    process.exit(1);
  }
  return path.join(rawDir, latest);
}
