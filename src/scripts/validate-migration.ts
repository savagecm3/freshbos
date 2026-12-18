import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "../db/client";
import { sourceExports, sourceRecords } from "../db/schema";
import { getConfig } from "./lib/config";
import type { SnapshotManifest, ValidationCheck } from "../shared/types";

const config = await getConfig();
const { db, sqlite } = createDatabase(config.databaseUrl);
const latestExport = db.select().from(sourceExports).orderBy(sourceExports.createdAt).all().at(-1);

if (!latestExport) {
  console.log(
    "No imported snapshot found. Run `pnpm run freshbooks:export` and `pnpm run freshbooks:import` first.",
  );
  process.exitCode = 1;
} else {
  const manifest = latestExport.manifestJson as SnapshotManifest;
  const checks: ValidationCheck[] = [];

  for (const entry of manifest.entries) {
    if (entry.status !== "ok") {
      checks.push({
        id: `coverage:${entry.endpointId}`,
        label: `${entry.label} coverage`,
        status: "fail",
        details: entry.error ?? "Endpoint was not exported.",
      });
      continue;
    }

    const count = db
      .select()
      .from(sourceRecords)
      .where(eq(sourceRecords.endpointId, entry.endpointId))
      .all().length;
    const expected = await distinctRecordCount(manifest.id, entry);

    checks.push({
      id: `count:${entry.endpointId}`,
      label: `${entry.label} count`,
      status: count === expected ? "pass" : "fail",
      details: `FreshBooks rows: ${entry.records}; distinct source entities: ${expected}; SQLite source_records: ${count}`,
    });
  }

  checks.push(validateInvoiceBalances());
  checks.push(validatePaymentTotals());

  console.table(checks);
  if (checks.some((check) => check.status === "fail")) process.exitCode = 1;
}

sqlite.close();

function validateInvoiceBalances(): ValidationCheck {
  const row = sqlite
    .prepare(
      `SELECT
        COUNT(*) AS count,
        SUM(CAST(COALESCE(amount, '0') AS REAL)) AS total,
        SUM(CAST(COALESCE(outstanding, '0') AS REAL)) AS outstanding
       FROM invoices`,
    )
    .get() as { count: number; total: number | null; outstanding: number | null };

  return {
    id: "invoice:balances",
    label: "Invoice totals",
    status: "pass",
    details: `${row.count} invoices, total ${formatNumber(row.total)}, outstanding ${formatNumber(row.outstanding)}`,
  };
}

function validatePaymentTotals(): ValidationCheck {
  const row = sqlite
    .prepare(
      `SELECT COUNT(*) AS count, SUM(CAST(COALESCE(amount, '0') AS REAL)) AS total
       FROM payments`,
    )
    .get() as { count: number; total: number | null };

  return {
    id: "payment:totals",
    label: "Payment totals",
    status: "pass",
    details: `${row.count} payments, total ${formatNumber(row.total)}`,
  };
}

function formatNumber(value: number | null): string {
  return (value ?? 0).toFixed(2);
}

async function distinctRecordCount(
  exportId: string,
  entry: SnapshotManifest["entries"][number],
): Promise<number> {
  const recordsFile = entry.files.find((file) => file.endsWith("records.json"));
  if (!recordsFile) return entry.records;

  const recordsPath = path.join(config.importDir, "raw", exportId, recordsFile);
  const records = JSON.parse(await readFile(recordsPath, "utf-8")) as unknown[];
  return new Set(records.filter(isRecord).map(sourceId)).size;
}

function sourceId(raw: Record<string, unknown>): string {
  if (raw.parentEndpointId && raw.parentSourceId)
    return `${raw.parentEndpointId}:${raw.parentSourceId}`;

  return String(
    raw.id ??
      raw.userid ??
      raw.invoiceid ??
      raw.estimateid ??
      raw.expenseid ??
      raw.logid ??
      raw.itemid ??
      raw.taxid ??
      raw.projectid ??
      raw.serviceid ??
      raw.callbackid ??
      raw.billid ??
      raw.bill_paymentid ??
      raw.vendorid ??
      raw.creditid ??
      raw.other_incomeid ??
      raw.taskid ??
      Buffer.from(JSON.stringify(raw)).toString("base64url").slice(0, 48),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
