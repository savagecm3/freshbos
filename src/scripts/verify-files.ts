import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createDatabase } from "../db/client";
import { resolveStoredFilePath } from "./lib/stored-files";
import { getConfig } from "./lib/config";

type FileRow = {
  source_id: string;
  local_path: string | null;
  storage_status: string;
  sha256: string | null;
};

const config = await getConfig();
const { sqlite } = createDatabase(config.databaseUrl);
const files = sqlite
  .prepare("SELECT source_id, local_path, storage_status, sha256 FROM files")
  .all() as FileRow[];

let verified = 0;
let metadataOnly = 0;
let missing = 0;
let hashMismatch = 0;

for (const file of files) {
  if (!file.local_path) {
    metadataOnly += 1;
    continue;
  }

  try {
    const fullPath = resolveStoredFilePath(config.importDir, file.local_path);
    const bytes = await readFile(fullPath);
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const info = await stat(fullPath);
    if (file.sha256 && file.sha256 !== checksum) {
      sqlite
        .prepare("UPDATE files SET storage_status = ? WHERE source_id = ?")
        .run("hash_mismatch", file.source_id);
      hashMismatch += 1;
      continue;
    }
    sqlite
      .prepare(
        "UPDATE files SET sha256 = ?, byte_length = ?, storage_status = ? WHERE source_id = ?",
      )
      .run(
        checksum,
        info.size,
        file.storage_status === "stored" ? "stored" : "downloaded",
        file.source_id,
      );
    verified += 1;
  } catch {
    sqlite
      .prepare("UPDATE files SET storage_status = ? WHERE source_id = ?")
      .run("missing", file.source_id);
    missing += 1;
  }
}

sqlite.close();

console.table([
  { status: "downloaded", count: verified },
  { status: "metadata_only", count: metadataOnly },
  { status: "missing", count: missing },
  { status: "hash_mismatch", count: hashMismatch },
]);

if (metadataOnly > 0 || missing > 0 || hashMismatch > 0) process.exitCode = 1;
