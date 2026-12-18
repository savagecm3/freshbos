import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveImportIdentity } from "../importers/context";
import { resolveStoredFilePath } from "./lib/stored-files";
import { getConfig } from "./lib/config";
import type { SnapshotManifest } from "../shared/types";

/**
 * Downloads expense receipts and the business logo referenced by a FreshBooks
 * snapshot into <FRESHBOS_DATA_DIR>/files/blobs, and writes
 * files/downloaded-manifest.json for `pnpm run freshbooks:import`. Each entry's
 * localPath is a storage key relative to <FRESHBOS_DATA_DIR>/files (e.g.
 * `blobs/expense-attachment-1.pdf`), the same key the server reads files by.
 *
 *   pnpm run freshbooks:files [--snapshot=<dir>] [--business=<id>]
 *
 * Uses the latest snapshot in <FRESHBOS_DATA_DIR>/raw unless --snapshot is given.
 */

type JsonRecord = Record<string, unknown>;

export type DownloadedFileManifestEntry = {
  fileSourceId: string;
  attachmentSourceId: string | null;
  expenseSourceId: string | null;
  localPath: string;
  sha256: string;
  byteLength: number;
  mediaType: string;
  originalFilename: string | null;
  downloadedAt: string;
};

type DownloadTask = {
  fileSourceId: string;
  attachmentSourceId: string | null;
  expenseSourceId: string | null;
  jwt: string;
  url: string;
  mediaType: string;
  originalFilename: string | null;
  expectedLength: number | null;
  localPath: string;
};

const CONCURRENCY = 25;

/** Ids come from the snapshot; keep them to a filename-safe alphabet so a key can never leave blobs/. */
const safeKeyPart = (id: string) => id.replaceAll(/[^A-Za-z0-9_-]/g, "_");

const argValue = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length);

const config = await getConfig();
if (!config.freshBooksAccessToken) {
  console.error(
    "Missing FreshBooks access token. Run `pnpm run freshbooks:auth-url`, then `pnpm run freshbooks:token --code=...` first.",
  );
  process.exit(1);
}

const snapshotDir = await resolveSnapshotDir(config.importDir);
const filesDir = path.join(config.importDir, "files");
const blobsDir = path.join(filesDir, "blobs");
await mkdir(blobsDir, { recursive: true });

const manifest = JSON.parse(
  await readFile(path.join(snapshotDir, "manifest.json"), "utf-8"),
) as SnapshotManifest;
const expenses = await readRecords("expenses");
const invoices = await readRecords("invoices");
const identity = resolveImportIdentity(await readRecords("users"), {
  businessId: argValue("business") ?? manifest.businessId ?? null,
  accountId: manifest.accountId ?? null,
});
// Must match the id used by import-snapshot.ts
const logoFileSourceId = `logo:${identity.businessSourceId}`;

const tasksBySourceId = new Map<string, DownloadTask>();

for (const exp of expenses) {
  const expenseSourceId = String(exp.id ?? exp.expenseid);
  const att = isRecord(exp.attachment) ? exp.attachment : undefined;
  if (!att) continue;
  const jwt = typeof att.jwt === "string" && att.jwt.trim() ? att.jwt.trim() : undefined;
  if (!jwt) continue;

  // Same id the importer gives the attachment (importers/expenses.ts), so the manifest entry is found.
  const attachmentSourceId = String(att.id ?? att.attachmentid);
  const fileSourceId = `expense-attachment:${attachmentSourceId}`;
  const decoded = decodeJwtPayload(jwt);
  const mediaType =
    (typeof att.media_type === "string" && att.media_type) ||
    (typeof decoded?.media_type === "string" && decoded.media_type) ||
    "application/octet-stream";
  const originalFilename =
    typeof decoded?.original_filename === "string" ? decoded.original_filename : null;
  const expectedLength = typeof decoded?.length === "number" ? decoded.length : null;
  const ext = extensionForMediaType(mediaType, originalFilename);
  const localPath = `blobs/expense-attachment-${safeKeyPart(attachmentSourceId)}${ext}`;

  tasksBySourceId.set(fileSourceId, {
    fileSourceId,
    attachmentSourceId,
    expenseSourceId,
    jwt,
    url: `https://my.freshbooks.com/service/uploads/attachments/${jwt}`,
    mediaType,
    originalFilename,
    expectedLength,
    localPath,
  });
}

// The business logo is referenced from invoice presentation settings
let logoSrc: string | undefined;
for (const inv of invoices) {
  const pres = isRecord(inv.presentation) ? inv.presentation : undefined;
  if (pres && typeof pres.image_logo_src === "string" && pres.image_logo_src.trim()) {
    logoSrc = pres.image_logo_src.trim();
    break;
  }
}

if (logoSrc) {
  const logoJwt = logoSrc.split("/").pop()!;
  const decoded = decodeJwtPayload(logoJwt);
  const originalFilename =
    typeof decoded?.original_filename === "string" ? decoded.original_filename : null;
  const mediaType = typeof decoded?.media_type === "string" ? decoded.media_type : "image/png";
  const expectedLength = typeof decoded?.length === "number" ? decoded.length : null;
  const localPath = `blobs/logo-${safeKeyPart(identity.businessSourceId)}${extensionForMediaType(mediaType, originalFilename)}`;

  tasksBySourceId.set(logoFileSourceId, {
    fileSourceId: logoFileSourceId,
    attachmentSourceId: logoFileSourceId,
    expenseSourceId: null,
    jwt: logoJwt,
    url: `https://my.freshbooks.com/service/uploads/images/${logoJwt}`,
    mediaType,
    originalFilename,
    expectedLength,
    localPath,
  });
}

const allTasks = Array.from(tasksBySourceId.values());
console.log(`Prepared ${allTasks.length} binary download tasks (concurrency: ${CONCURRENCY})...`);

const manifestPath = path.join(filesDir, "downloaded-manifest.json");
let existingManifest: Record<string, DownloadedFileManifestEntry> = {};
try {
  existingManifest = JSON.parse(await readFile(manifestPath, "utf-8")) as Record<
    string,
    DownloadedFileManifestEntry
  >;
} catch {
  existingManifest = {};
}

const results = new Map<string, DownloadedFileManifestEntry>();
let completed = 0;
let skippedExisting = 0;
let downloadedFresh = 0;
let failed = 0;
let cursor = 0;
let rateLimitPauseUntil = 0;

async function worker() {
  while (true) {
    const index = cursor++;
    if (index >= allTasks.length) break;
    const task = allTasks[index]!;

    try {
      const entry = await processTask(task);
      results.set(task.fileSourceId, entry);
      completed += 1;
      if (completed % 200 === 0 || completed === allTasks.length) {
        console.log(
          `Progress: ${completed}/${allTasks.length} (downloaded: ${downloadedFresh}, cached: ${skippedExisting}, failed: ${failed})`,
        );
      }
    } catch (error) {
      failed += 1;
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`Failed ${task.fileSourceId}: ${msg}`);
    }
  }
}

async function processTask(task: DownloadTask): Promise<DownloadedFileManifestEntry> {
  const absPath = resolveStoredFilePath(config.importDir, task.localPath);
  const existing = existingManifest[task.fileSourceId];

  // Check if already downloaded with matching size
  try {
    const info = await stat(absPath);
    if (info.size > 0 && (task.expectedLength === null || info.size === task.expectedLength)) {
      skippedExisting += 1;
      if (existing && existing.byteLength === info.size && existing.sha256) {
        return { ...existing, localPath: task.localPath };
      }
      const bytes = await readFile(absPath);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      return {
        fileSourceId: task.fileSourceId,
        attachmentSourceId: task.attachmentSourceId,
        expenseSourceId: task.expenseSourceId,
        localPath: task.localPath,
        sha256,
        byteLength: bytes.byteLength,
        mediaType: existing?.mediaType ?? task.mediaType,
        originalFilename: task.originalFilename,
        downloadedAt: existing?.downloadedAt ?? new Date().toISOString(),
      };
    }
  } catch {
    // file does not exist yet
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const now = Date.now();
    if (rateLimitPauseUntil > now) {
      await new Promise((r) => setTimeout(r, rateLimitPauseUntil - now));
    }

    try {
      const response = await fetch(task.url, {
        headers: {
          Authorization: `Bearer ${config.freshBooksAccessToken}`,
        },
      });
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(15000, attempt * 2500);
        rateLimitPauseUntil = Math.max(rateLimitPauseUntil, Date.now() + waitMs);
        throw new Error(`HTTP 429 Too Many Requests`);
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const arrayBuffer = await response.arrayBuffer();
      const bytes = Buffer.from(arrayBuffer);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
      const mediaType = contentType || task.mediaType;
      const sha256 = createHash("sha256").update(bytes).digest("hex");

      await writeFile(absPath, bytes);
      downloadedFresh += 1;

      return {
        fileSourceId: task.fileSourceId,
        attachmentSourceId: task.attachmentSourceId,
        expenseSourceId: task.expenseSourceId,
        localPath: task.localPath,
        sha256,
        byteLength: bytes.byteLength,
        mediaType,
        originalFilename: task.originalFilename,
        downloadedAt: new Date().toISOString(),
      };
    } catch (error) {
      lastError = error;
      if (attempt < 12) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
  }

  throw lastError;
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const orderedManifest: Record<string, DownloadedFileManifestEntry> = {};
for (const key of Array.from(results.keys()).sort()) {
  orderedManifest[key] = results.get(key)!;
}

await writeFile(manifestPath, `${JSON.stringify(orderedManifest, null, 2)}\n`);

const mediaTypeCounts: Record<string, number> = {};
let totalBytes = 0;
for (const entry of Object.values(orderedManifest)) {
  mediaTypeCounts[entry.mediaType] = (mediaTypeCounts[entry.mediaType] ?? 0) + 1;
  totalBytes += entry.byteLength;
}

console.log(`\nWrote ${Object.keys(orderedManifest).length} entries to ${manifestPath}`);
console.log(
  `Total bytes downloaded: ${totalBytes} (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`,
);
console.log("Media type breakdown:", mediaTypeCounts);

if (failed > 0) {
  process.exitCode = 1;
}

async function resolveSnapshotDir(importDir: string): Promise<string> {
  const explicit = argValue("snapshot");
  if (explicit) return explicit;
  const rawDir = path.join(importDir, "raw");
  const latest = (await readdir(rawDir, { withFileTypes: true }).catch(() => []))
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

async function readRecords(endpointId: string): Promise<JsonRecord[]> {
  const file = path.join(snapshotDir, endpointId, "records.json");
  try {
    return JSON.parse(await readFile(file, "utf-8")) as JsonRecord[];
  } catch {
    return [];
  }
}

function extensionForMediaType(mediaType: string, originalFilename: string | null): string {
  const lower = mediaType.toLowerCase();
  if (lower.includes("pdf")) return ".pdf";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("png")) return ".png";
  if (lower.includes("gif")) return ".gif";
  if (originalFilename) {
    const ext = path.extname(originalFilename).toLowerCase();
    if (/^\.[a-z0-9]{1,10}$/.test(ext)) return ext;
  }
  return ".bin";
}

function decodeJwtPayload(token: string | null | undefined): JsonRecord | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8")) as JsonRecord;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
