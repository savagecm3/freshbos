import fs from "node:fs";
import path from "node:path";
import { createDatabase } from "../db/client";
import { resolveStoredFilePath } from "./lib/stored-files";
import { getConfig } from "./lib/config";

/**
 * Ordered list of all 39+ Freshbos domain tables so foreign-key parent tables
 * (e.g., source_exports, businesses, clients, invoices, expenses, files) are seeded first.
 */
const DOMAIN_TABLES_ORDERED = [
  "source_exports",
  "businesses",
  "business_settings",
  "accounts",
  "users",
  "memberships",
  "permissions",
  "clients",
  "client_contacts",
  "sent_emails",
  "taxes",
  "items",
  "services",
  "service_rates",
  "tasks",
  "projects",
  "project_services",
  "time_entries",
  "estimates",
  "estimate_lines",
  "invoices",
  "invoice_lines",
  "invoice_payment_options",
  "credit_notes",
  "credit_note_lines",
  "payments",
  "online_payment_orders",
  "checkout_links",
  "other_incomes",
  "expense_categories",
  "expenses",
  "expense_taxes",
  "files",
  "expense_attachments",
  "file_links",
  "bill_vendors",
  "bills",
  "bill_lines",
  "bill_payments",
  "journal_entry_accounts",
  "journal_entry_sub_accounts",
  "journal_entry_details",
  "manual_journal_entries",
  "report_runs",
  "report_rows",
  "recurring_profiles",
  "retainers",
  "bank_connections",
  "bank_transactions",
  "app_events",
] as const;

const RAW_MIRROR_TABLES = ["generic_resources", "business_resources", "source_records"] as const;

function escapeSqlValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "1" : "0";
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `X'${Buffer.from(value).toString("hex")}'`;
  }
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return `'${str.replaceAll("'", "''")}'`;
}

/** Keys never copied into a seed export (passwords, tokens, API secrets, bank credentials). */
const SECRET_KEY_RE =
  /pass(word)?|secret|token|salt|api[_-]?key|private[_-]?key|access[_-]?url|credential/i;

function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = redactSecrets(child);
  }
  return out;
}

/** Redact secret columns and secret keys inside JSON columns. */
function redactColumn(column: string, value: unknown): unknown {
  if (SECRET_KEY_RE.test(column)) return null;
  if (typeof value === "string" && /_json$/.test(column)) {
    try {
      return JSON.stringify(redactSecrets(JSON.parse(value)));
    } catch {
      return value;
    }
  }
  return value;
}

function quoteIdentifier(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

async function seedRunningWorker(seedUrl: string, statements: string[]) {
  const token = process.env.ADMIN_SEED_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "Set ADMIN_SEED_TOKEN (the same value configured on the Worker) to seed a running Worker.",
    );
  }
  const endpoint = `${seedUrl.replace(/\/$/, "")}/api/admin/seed-sql`;
  const batchSize = 250;
  let executed = 0;

  for (let i = 0; i < statements.length; i += batchSize) {
    const batch = statements.slice(i, i + batchSize);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ statements: batch }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to seed batch at index ${i} (${res.status}): ${errText}`);
    }
    executed += batch.length;
    process.stdout.write(`\rSeeded ${executed}/${statements.length} statements to ${endpoint}...`);
  }
  console.log("\nWorker database seed complete!");
}

async function main() {
  const includeRaw = process.argv.includes("--include-raw");
  const seedUrlIndex = process.argv.indexOf("--seed-url");
  const seedUrl = seedUrlIndex !== -1 ? process.argv[seedUrlIndex + 1] : undefined;

  const config = await getConfig();
  const { sqlite } = createDatabase(config.databaseUrl);
  const outArg = process.argv.find((arg) => arg.startsWith("--out="))?.slice("--out=".length);
  const outDir = path.resolve(
    process.cwd(),
    outArg ?? path.join(path.dirname(config.databaseUrl.replace(/^file:/, "")), "cloudflare"),
  );
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Write data/cloudflare/seed-schema.sql
  const schemaPath = path.join(outDir, "seed-schema.sql");
  const schemaHeader = [
    "-- =============================================================================",
    "-- Freshbos Cloudflare Workers (Durable Object SQLite & D1) Schema DDL",
    `-- Generated at: ${new Date().toISOString()}`,
    "-- =============================================================================",
    "",
  ].join("\n");
  // The schema comes from the migrated database itself. (The Durable Object also
  // runs the same migrations on startup, so this file is for D1 / inspection.)
  const schemaSql = (
    sqlite
      .prepare(
        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name != 'bank_connection_credentials' ORDER BY type = 'index', rowid",
      )
      .all() as Array<{ sql: string }>
  )
    .map(
      (r) =>
        `${r.sql.replace(/^CREATE (TABLE|UNIQUE INDEX|INDEX) (?!IF NOT EXISTS)/, "CREATE $1 IF NOT EXISTS ")};`,
    )
    .join("\n\n");
  fs.writeFileSync(schemaPath, `${schemaHeader}${schemaSql}\n`, "utf-8");

  // 2. Build INSERT OR REPLACE statements for all domain tables
  const existingTables = new Set(
    (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );

  const tablesToExport: string[] = [
    ...DOMAIN_TABLES_ORDERED.filter((t) => existingTables.has(t)),
    ...(includeRaw ? RAW_MIRROR_TABLES.filter((t) => existingTables.has(t)) : []),
  ];

  const dataPath = path.join(outDir, "seed-data.sql");
  const writeStream = fs.createWriteStream(dataPath, { encoding: "utf-8" });

  writeStream.write(
    [
      "-- =============================================================================",
      "-- Freshbos Cloudflare Workers (Durable Object SQLite & D1) Domain Data Seed",
      `-- Generated at: ${new Date().toISOString()}`,
      `-- Tables exported: ${tablesToExport.length}`,
      "-- =============================================================================",
      "",
    ].join("\n"),
  );

  const tableStats: Array<{ table: string; rows: number }> = [];
  const allStatementsForRemoteSeed: string[] = [];
  let totalExportedRows = 0;

  for (const tableName of tablesToExport) {
    const columnsInfo = sqlite
      .prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`)
      .all() as Array<{
      name: string;
    }>;
    if (columnsInfo.length === 0) continue;

    const colNames = columnsInfo.map((c) => c.name);
    const quotedCols = colNames.map(quoteIdentifier).join(", ");
    const rows = sqlite.prepare(`SELECT * FROM ${quoteIdentifier(tableName)}`).all() as Array<
      Record<string, unknown>
    >;

    tableStats.push({ table: tableName, rows: rows.length });
    totalExportedRows += rows.length;

    if (rows.length === 0) continue;

    writeStream.write(`\n-- Table: ${tableName} (${rows.length} rows)\n`);

    for (const row of rows) {
      const valuesList = colNames
        .map((col) => escapeSqlValue(redactColumn(col, row[col])))
        .join(", ");
      const stmt = `INSERT OR REPLACE INTO ${quoteIdentifier(tableName)} (${quotedCols}) VALUES (${valuesList});`;
      writeStream.write(`${stmt}\n`);
      if (seedUrl) {
        allStatementsForRemoteSeed.push(stmt);
      }
    }
  }

  await new Promise<void>((resolve, reject) => {
    writeStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
  });

  // 3. Generate data/cloudflare/upload-r2-receipts.mjs
  const fileRows = sqlite
    .prepare(
      "SELECT source_id, local_path, media_type, original_filename, byte_length FROM files WHERE local_path IS NOT NULL ORDER BY id",
    )
    .all() as Array<{
    source_id: string;
    local_path: string;
    media_type: string | null;
    original_filename: string | null;
    byte_length: number | null;
  }>;

  // full_path: where the bytes are on this machine (local_path is a storage key under <importDir>/files).
  const manifestRows = fileRows.map((row) => ({
    ...row,
    full_path: resolveStoredFilePath(config.importDir, row.local_path),
  }));
  const manifestPath = path.join(outDir, "r2-files-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifestRows, null, 2), "utf-8");

  const uploadScriptPath = path.join(outDir, "upload-r2-receipts.mjs");
  const uploadScriptContent = `#!/usr/bin/env node
/**
 * Uploads all ${fileRows.length} Freshbos receipt & logo files
 * to the Cloudflare R2 bucket ("freshbos-receipts") or to a running Worker instance.
 *
 * Usage:
 *   # Seed a running local or remote Worker over HTTP (fastest; needs ADMIN_SEED_TOKEN):
 *   ADMIN_SEED_TOKEN=... node upload-r2-receipts.mjs --worker-url http://localhost:5173
 *
 *   # Or upload with the cf CLI (--local by default, or --remote for production R2):
 *   node data/cloudflare/upload-r2-receipts.mjs --cf [--remote]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = ${JSON.stringify(process.cwd())};
const manifestPath = path.join(__dirname, "r2-files-manifest.json");
const files = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

const args = process.argv.slice(2);
const workerUrlIdx = args.indexOf("--worker-url");
const workerUrl = workerUrlIdx !== -1 ? args[workerUrlIdx + 1] : "http://localhost:5173";
const useCfCli = args.includes("--cf");
const isRemote = args.includes("--remote");
const concurrency = Number(process.env.R2_UPLOAD_CONCURRENCY ?? 16);
const seedToken = process.env.ADMIN_SEED_TOKEN?.trim();

async function uploadToWorkerEndpoint() {
  if (!seedToken) {
    throw new Error("Set ADMIN_SEED_TOKEN (the same value configured on the Worker) to upload files.");
  }
  const baseUrl = workerUrl.replace(/\\/$/, "");
  console.log(\`Uploading \${files.length} files to Worker R2 at \${baseUrl} (concurrency=\${concurrency})...\`);
  let uploaded = 0;
  let skipped = 0;
  let index = 0;

  async function worker() {
    while (index < files.length) {
      const current = files[index++];
      const fullPath = current.full_path ?? path.resolve(rootDir, current.local_path);
      if (!fs.existsSync(fullPath)) {
        skipped++;
        continue;
      }
      const bytes = fs.readFileSync(fullPath);
      const res = await fetch(\`\${baseUrl}/api/admin/seed-r2/\${encodeURIComponent(current.source_id)}\`, {
        method: "PUT",
        headers: {
          "Content-Type": current.media_type || "application/octet-stream",
          Authorization: \`Bearer \${seedToken}\`,
        },
        body: bytes,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(\`Failed uploading \${current.source_id} (\${res.status}): \${text}\`);
      }
      uploaded++;
      if (uploaded % 100 === 0 || uploaded === files.length) {
        process.stdout.write(\`\\rUploaded \${uploaded}/\${files.length} files...\`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  console.log(\`\\nDone! Uploaded \${uploaded} files (skipped \${skipped}).\`);
}

function uploadViaCfCli() {
  const target = isRemote ? "remote" : "local";
  console.log(\`Uploading \${files.length} files to R2 bucket 'freshbos-receipts' (\${target})...\`);
  let uploaded = 0;
  for (const item of files) {
    const fullPath = item.full_path ?? path.resolve(rootDir, item.local_path);
    if (!fs.existsSync(fullPath)) continue;
    const res = spawnSync(
      "npx",
      [
        "cf",
        "r2",
        "objects",
        "put",
        item.source_id,
        "--bucket-name",
        "freshbos-receipts",
        "--file",
        fullPath,
        "--content-type",
        item.media_type || "application/octet-stream",
        ...(isRemote ? [] : ["--local"]),
      ],
      { stdio: "inherit", cwd: rootDir },
    );
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
    uploaded++;
  }
  console.log(\`Uploaded \${uploaded} files via the cf CLI.\`);
}

if (useCfCli) {
  uploadViaCfCli();
} else {
  uploadToWorkerEndpoint().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
`;
  fs.writeFileSync(uploadScriptPath, uploadScriptContent, { encoding: "utf-8", mode: 0o755 });

  sqlite.close();

  const schemaStat = fs.statSync(schemaPath);
  const dataStat = fs.statSync(dataPath);

  console.log("Cloudflare Workers seed artifacts generated:");
  console.log(`  - Schema DDL:       ${schemaPath} (${(schemaStat.size / 1024).toFixed(1)} KB)`);
  console.log(
    `  - Domain Seed SQL:  ${dataPath} (${(dataStat.size / (1024 * 1024)).toFixed(2)} MB, ${totalExportedRows} rows across ${tableStats.length} tables)`,
  );
  console.log(
    `  - R2 Upload Script: ${uploadScriptPath} (${fileRows.length} receipt & logo files)`,
  );

  if (seedUrl) {
    await seedRunningWorker(seedUrl, allStatementsForRemoteSeed);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
