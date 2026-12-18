import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createDatabase } from "../db/client";
import { getConfig } from "./lib/config";

const config = await getConfig();
const { sqlite } = createDatabase(config.databaseUrl);
const rows = sqlite
  .prepare(
    `SELECT
      f.source_id AS sourceId,
      f.original_filename AS originalFilename,
      f.local_path AS localPath,
      f.media_type AS mediaType,
      f.byte_length AS byteLength,
      f.sha256 AS sha256,
      f.storage_status AS storageStatus,
      f.source_bucket AS sourceBucket,
      f.source_key AS sourceKey,
      f.source_filename AS sourceFilename,
      fl.entity_type AS entityType,
      fl.entity_source_id AS entitySourceId,
      fl.relation AS relation
    FROM files f
    LEFT JOIN file_links fl ON fl.file_source_id = f.source_id
    ORDER BY fl.entity_type, fl.entity_source_id, f.source_id`,
  )
  .all();
sqlite.close();

const outputDir = path.join(config.importDir, "files");
await mkdir(outputDir, { recursive: true });
await writeFile(path.join(outputDir, "manifest.json"), `${JSON.stringify(rows, null, 2)}\n`);
await writeFile(
  path.join(outputDir, "manifest.md"),
  renderMarkdown(rows as Array<Record<string, unknown>>),
);
console.log(`Wrote file manifest with ${rows.length} rows to ${outputDir}`);

function renderMarkdown(files: Array<Record<string, unknown>>): string {
  const lines = [
    "# Freshbos File Manifest",
    "",
    "| Entity | Source ID | File | Media | Status |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const file of files) {
    lines.push(
      `| ${file.entityType ?? ""} | ${file.entitySourceId ?? ""} | ${file.originalFilename ?? file.sourceFilename ?? file.sourceId} | ${file.mediaType ?? ""} | ${file.storageStatus ?? ""} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
