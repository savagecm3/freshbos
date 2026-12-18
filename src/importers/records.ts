/**
 * Writing FreshBooks records into the database. Shared by the CLI import (src/scripts/import-snapshot.ts)
 * and the in-app import job (src/server/freshbooks/import-job.ts), so both produce the same rows.
 * Runtime-agnostic: no Node APIs, only the synchronous SQLite handle.
 *
 * Re-imports are idempotent: every write is an upsert keyed on the FreshBooks source id. Records
 * created in Freshbos (source ids starting with "local-") are never touched.
 */
import { importDomainRecord, normalizeEstimateStatus, normalizeInvoiceStatus } from "./index";
import { decodeJwtPayload, isRecord, money, numberOrNull, sourceId, stringOrNull } from "./context";
import type { ImportContext, ImportIdentity, JsonRecord } from "./context";
import type { SqliteDatabase } from "../db/d1-adapter";
import { countryToCode } from "../shared/countries";

/**
 * - merge (default): add records that are new in FreshBooks; previously imported records are left
 *   alone, so edits made in Freshbos are kept.
 * - refresh: overwrite previously imported records with the FreshBooks copy.
 * Records created in Freshbos are never touched in either mode.
 */
export type ImportMode = "merge" | "refresh";

/** Endpoints whose rows live only in their own normalized tables (not in generic_resources). */
const NORMALIZED_ONLY = new Set(["clients", "invoices", "estimates", "payments", "expenses"]);

/**
 * Normalized tables where Freshbos itself also creates records, with numeric source ids (max + 1).
 * A FreshBooks record can then carry the same id as a record made in Freshbos.
 */
const LOCALLY_CREATED_TABLES: Record<string, string> = {
  clients: "clients",
  invoices: "invoices",
  estimates: "estimates",
  payments: "payments",
  expenses: "expenses",
  expenseCategories: "expense_categories",
  items: "items",
  taxes: "taxes",
  projects: "projects",
  services: "services",
  tasks: "tasks",
  timeEntries: "time_entries",
  creditNotes: "credit_notes",
  otherIncomes: "other_incomes",
  billVendors: "bill_vendors",
  bills: "bills",
  billPayments: "bill_payments",
};

/**
 * - imported: written to the database.
 * - skipped: imported before and left alone (merge mode).
 * - conflicts: NOT imported because a record created in Freshbos already uses that id. Importing
 *   it would overwrite the local record, so it is reported instead.
 */
export type BatchResult = { imported: number; skipped: number; conflicts: string[] };

/**
 * Imports one batch of raw records of an endpoint in a single transaction: the raw JSON in
 * `source_records`, the normalized rows (importDomainRecord), and the summary rows.
 */
export function importRecordBatch(
  ctx: ImportContext,
  options: { exportId: string; mode: ImportMode },
  endpointId: string,
  records: unknown[],
): BatchResult {
  const { sqlite } = ctx;
  const result: BatchResult = { imported: 0, skipped: 0, conflicts: [] };
  // Report snapshots are read-only data from FreshBooks, so they are always refreshed.
  const skipExisting = options.mode === "merge" && !endpointId.startsWith("report:");
  const alreadyImported = sqlite.prepare(
    "SELECT 1 FROM source_records WHERE endpoint_id = ? AND source_id = ? LIMIT 1",
  );
  const localTable = LOCALLY_CREATED_TABLES[endpointId];
  // A row with this id that no import wrote: a record created in Freshbos.
  const locallyCreated = localTable
    ? sqlite.prepare(`SELECT 1 FROM "${localTable}" WHERE source_id = ? LIMIT 1`)
    : null;
  const run = sqlite.transaction((batch: unknown[]) => {
    for (const raw of batch) {
      if (!isRecord(raw)) continue;
      const id = sourceId(raw);
      const wasImported = Boolean(alreadyImported.get(endpointId, id));
      if (skipExisting && wasImported) {
        result.skipped += 1;
        continue;
      }
      if (!wasImported && locallyCreated?.get(id)) {
        result.conflicts.push(id);
        continue;
      }
      const meta = { exportId: options.exportId, importedAt: ctx.importedAt };
      upsertSourceRecord(sqlite, meta, endpointId, raw);
      importDomainRecord(ctx, endpointId, raw);
      // importExpense also writes the expense's category. Record it as imported, or the later
      // expenseCategories step finds the row without a source record and reports it as a conflict.
      if (endpointId === "expenses" && isRecord(raw.category))
        upsertSourceRecord(sqlite, meta, "expenseCategories", raw.category);
      upsertBusinessResource(sqlite, endpointId, raw);
      if (!NORMALIZED_ONLY.has(endpointId)) upsertGeneric(sqlite, endpointId, raw);
      result.imported += 1;
    }
  });
  run(records);
  return result;
}

/**
 * Only removes stale rows that a previous import itself created. Records created
 * in Freshbos (source ids starting with "local-") are never touched by an import.
 */
export function cleanupStaleRows(sqlite: SqliteDatabase): void {
  sqlite.exec(`DELETE FROM report_runs WHERE source_id = report_type;`);
}

/** Records the export (snapshot or in-app run) the imported rows came from. */
export function recordSourceExport(
  sqlite: SqliteDatabase,
  manifest: {
    id: string;
    createdAt: string;
    accountId?: string | null;
    businessId?: string | null;
  },
  manifestJson: unknown = manifest,
): void {
  sqlite
    .prepare(
      `INSERT INTO source_exports (id, created_at, account_id, business_id, manifest_json)
       VALUES (@id, @createdAt, @accountId, @businessId, @manifestJson)
       ON CONFLICT(id) DO UPDATE SET
         created_at = excluded.created_at,
         account_id = excluded.account_id,
         business_id = excluded.business_id,
         manifest_json = excluded.manifest_json`,
    )
    .run({
      id: manifest.id,
      createdAt: manifest.createdAt,
      accountId: manifest.accountId ?? null,
      businessId: manifest.businessId ?? null,
      manifestJson: JSON.stringify(manifestJson),
    });
}

export function linkTimeEntriesToInvoices(sqlite: SqliteDatabase): void {
  const rows = sqlite
    .prepare(
      `SELECT invoice_source_id, modern_time_entries_json
       FROM invoice_lines
       WHERE modern_time_entries_json IS NOT NULL
         AND modern_time_entries_json != '[]'`,
    )
    .all() as Array<{ invoice_source_id: string; modern_time_entries_json: string }>;

  const updateTe = sqlite.prepare(
    "UPDATE time_entries SET invoice_source_id = ? WHERE source_id = ?",
  );
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.modern_time_entries_json) as unknown[];
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        const teId = isRecord(item) ? stringOrNull(item.id) : stringOrNull(item);
        if (teId) updateTe.run(row.invoice_source_id, teId);
      }
    } catch {
      // ignore malformed JSON
    }
  }
}

/** The file source id of the imported business logo. The file downloaders use the same id. */
export function logoFileSourceId(identity: ImportIdentity): string {
  return `logo:${identity.businessSourceId}`;
}

/** The business logo URL from the first invoice that has one (FreshBooks keeps it in invoice presentation). */
export function findLogoSrc(invoices: Iterable<unknown>): string | null {
  for (const inv of invoices) {
    const pres = isRecord(inv) && isRecord(inv.presentation) ? inv.presentation : undefined;
    const src = pres ? stringOrNull(pres.image_logo_src) : null;
    if (src) return src;
  }
  return null;
}

/** Upserts the logo's `files` row and links it to the business. Returns its file source id, or null when there is no logo. */
export function importLogoFile(ctx: ImportContext, logoSrc: string | null): string | null {
  const { sqlite, identity } = ctx;
  const logoSourceId = logoFileSourceId(identity);
  const downloaded = ctx.downloadedFiles?.[logoSourceId];
  if (!logoSrc && !downloaded) return null;

  const hasDownloaded = Boolean(downloaded?.localPath && (ctx.hasStoredFile?.(downloaded) ?? true));
  const decoded = decodeJwtPayload(logoSrc?.split("/").pop() ?? null);
  const originalFilename = downloaded?.originalFilename ?? stringOrNull(decoded?.original_filename);

  sqlite
    .prepare(
      `INSERT INTO files (
        source_id, original_filename, media_type, byte_length, sha256, local_path,
        storage_status, source_jwt, source_bucket, source_key, source_filename,
        downloaded_at, raw_json
      ) VALUES (
        @sourceId, @originalFilename, @mediaType, @byteLength, @sha256, @localPath,
        @storageStatus, @sourceJwt, @sourceBucket, @sourceKey, @sourceFilename,
        @downloadedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        original_filename = excluded.original_filename,
        media_type = excluded.media_type,
        byte_length = excluded.byte_length,
        sha256 = COALESCE(excluded.sha256, files.sha256),
        local_path = COALESCE(excluded.local_path, files.local_path),
        storage_status = CASE
          WHEN excluded.storage_status = 'downloaded' THEN 'downloaded'
          ELSE files.storage_status
        END,
        downloaded_at = COALESCE(excluded.downloaded_at, files.downloaded_at),
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: logoSourceId,
      originalFilename,
      mediaType: downloaded?.mediaType ?? stringOrNull(decoded?.media_type) ?? "image/png",
      byteLength: downloaded?.byteLength ?? numberOrNull(decoded?.length),
      sha256: hasDownloaded ? (downloaded?.sha256 ?? null) : null,
      localPath: hasDownloaded ? (downloaded?.localPath ?? null) : null,
      storageStatus: hasDownloaded ? "downloaded" : "metadata_only",
      sourceJwt: null,
      sourceBucket: stringOrNull(decoded?.bucket),
      sourceKey: stringOrNull(decoded?.key),
      sourceFilename: stringOrNull(decoded?.filename) ?? originalFilename,
      downloadedAt: hasDownloaded ? (downloaded?.downloadedAt ?? null) : null,
      rawJson: JSON.stringify({ image_logo_src: logoSrc, downloaded: downloaded ?? null }),
    });

  sqlite
    .prepare(
      "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?",
    )
    .run(logoSourceId, "business", identity.businessSourceId);
  sqlite
    .prepare(
      `INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation)
       VALUES (?, ?, ?, ?)`,
    )
    .run(logoSourceId, "business", identity.businessSourceId, "logo");
  return logoSourceId;
}

/**
 * Fill business settings from the imported FreshBooks business. A re-import (or
 * an import into a business created during onboarding) only fills settings that
 * are still empty: anything the user has edited in Freshbos is kept. Payment and
 * email credentials are never imported.
 */
export function importBusinessSettings(
  sqlite: SqliteDatabase,
  identity: ImportIdentity,
  logoFileSourceId: string | null,
): void {
  const biz = sqlite
    .prepare(
      `SELECT name, default_currency_code, country, address_street, address_city,
              address_province, address_postal_code, address_country, phone_number
       FROM businesses WHERE source_id = ?`,
    )
    .get(identity.businessSourceId) as
    | {
        name: string | null;
        default_currency_code: string | null;
        country: string | null;
        address_street: string | null;
        address_city: string | null;
        address_province: string | null;
        address_postal_code: string | null;
        address_country: string | null;
        phone_number: string | null;
      }
    | undefined;
  const user = sqlite
    .prepare("SELECT first_name, last_name, email FROM users WHERE source_id = ?")
    .get(identity.userSourceId) as
    | { first_name: string | null; last_name: string | null; email: string | null }
    | undefined;

  const values = {
    companyName: biz?.name ?? null,
    ownerName: [user?.first_name, user?.last_name].filter(Boolean).join(" ") || null,
    email: user?.email ?? null,
    phone: biz?.phone_number ?? null,
    street: biz?.address_street ?? null,
    city: biz?.address_city ?? null,
    province: biz?.address_province ?? null,
    postalCode: biz?.address_postal_code ?? null,
    country:
      countryToCode(biz?.address_country ?? biz?.country) ??
      biz?.address_country ??
      biz?.country ??
      null,
    baseCurrency: biz?.default_currency_code ?? identity.baseCurrency,
    logoFileSourceId,
  };

  const settingsRows = sqlite
    .prepare("SELECT business_source_id FROM business_settings")
    .all() as Array<{
    business_source_id: string | null;
  }>;
  const target =
    settingsRows.find((row) => row.business_source_id === identity.businessSourceId)
      ?.business_source_id ??
    (settingsRows.length === 1 ? settingsRows[0]!.business_source_id : undefined);

  if (target === undefined) {
    sqlite
      .prepare(
        `INSERT INTO business_settings (
          business_source_id, company_name, owner_name, email, phone, street, city, province,
          postal_code, country, base_currency, logo_file_source_id, raw_json
        ) VALUES (
          @businessSourceId, @companyName, @ownerName, @email, @phone, @street, @city, @province,
          @postalCode, @country, @baseCurrency, @logoFileSourceId, @rawJson
        )
        ON CONFLICT(business_source_id) DO NOTHING`,
      )
      .run({
        ...values,
        businessSourceId: identity.businessSourceId,
        rawJson: JSON.stringify({
          imported_from: "freshbooks",
          business_source_id: identity.businessSourceId,
        }),
      });
    return;
  }

  sqlite
    .prepare(
      `UPDATE business_settings SET
        company_name = COALESCE(NULLIF(company_name, ''), @companyName),
        owner_name = COALESCE(NULLIF(owner_name, ''), @ownerName),
        email = COALESCE(NULLIF(email, ''), @email),
        phone = COALESCE(NULLIF(phone, ''), @phone),
        street = COALESCE(NULLIF(street, ''), @street),
        city = COALESCE(NULLIF(city, ''), @city),
        province = COALESCE(NULLIF(province, ''), @province),
        postal_code = COALESCE(NULLIF(postal_code, ''), @postalCode),
        country = COALESCE(NULLIF(country, ''), @country),
        base_currency = COALESCE(NULLIF(base_currency, ''), @baseCurrency),
        logo_file_source_id = COALESCE(NULLIF(logo_file_source_id, ''), @logoFileSourceId)
      WHERE business_source_id IS @target`,
    )
    .run({ ...values, target });
}

export function upsertSourceRecord(
  sqlite: SqliteDatabase,
  meta: { exportId: string; importedAt: string },
  endpointId: string,
  raw: JsonRecord,
): void {
  const summary = summarizeRecord(endpointId, raw);

  sqlite
    .prepare(
      `INSERT INTO source_records (
        id, export_id, endpoint_id, source_id, source_number, display_name, status,
        currency_code, amount, updated_at, raw_json, imported_at
      ) VALUES (
        @id, @exportId, @endpointId, @sourceId, @sourceNumber, @displayName, @status,
        @currencyCode, @amount, @updatedAt, @rawJson, @importedAt
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        export_id = excluded.export_id,
        source_number = excluded.source_number,
        display_name = excluded.display_name,
        status = excluded.status,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json,
        imported_at = excluded.imported_at`,
    )
    .run({
      id: `${endpointId}:${summary.sourceId}`,
      exportId: meta.exportId,
      endpointId,
      sourceId: summary.sourceId,
      sourceNumber: summary.sourceNumber,
      displayName: summary.displayName,
      status: summary.status,
      currencyCode: summary.currencyCode,
      amount: summary.amount,
      updatedAt: summary.updatedAt,
      rawJson: JSON.stringify(raw),
      importedAt: meta.importedAt,
    });
}

export function upsertBusinessResource(
  sqlite: SqliteDatabase,
  endpointId: string,
  raw: JsonRecord,
): void {
  const summary = summarizeRecord(endpointId, raw);

  sqlite
    .prepare(
      `INSERT INTO business_resources (
        endpoint_id, source_id, source_number, title, client_source_id, project_source_id,
        invoice_source_id, parent_source_id, status, type, currency_code, amount, balance,
        start_date, end_date, issue_date, due_date, updated_at, visibility_state, raw_json
      ) VALUES (
        @endpointId, @sourceId, @sourceNumber, @title, @clientSourceId, @projectSourceId,
        @invoiceSourceId, @parentSourceId, @status, @type, @currencyCode, @amount, @balance,
        @startDate, @endDate, @issueDate, @dueDate, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        source_number = excluded.source_number,
        title = excluded.title,
        client_source_id = excluded.client_source_id,
        project_source_id = excluded.project_source_id,
        invoice_source_id = excluded.invoice_source_id,
        parent_source_id = excluded.parent_source_id,
        status = excluded.status,
        type = excluded.type,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        balance = excluded.balance,
        start_date = excluded.start_date,
        end_date = excluded.end_date,
        issue_date = excluded.issue_date,
        due_date = excluded.due_date,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      endpointId,
      sourceId: summary.sourceId,
      sourceNumber: summary.sourceNumber,
      title: summary.displayName,
      clientSourceId: stringOrNull(raw.clientid ?? raw.customerid ?? raw.client_id),
      projectSourceId: stringOrNull(raw.projectid ?? raw.project_id),
      invoiceSourceId: stringOrNull(raw.invoiceid ?? raw.invoice_id),
      parentSourceId: stringOrNull(raw.parentid ?? raw.parent_id ?? raw.billid ?? raw.bill_id),
      status: summary.status,
      type: stringOrNull(raw.type ?? raw.project_type ?? raw.billing_method),
      currencyCode: summary.currencyCode,
      amount: summary.amount,
      balance: money(raw.outstanding ?? raw.balance ?? raw.outstanding_balance).amount,
      startDate: stringOrNull(raw.started_at ?? raw.start_date ?? raw.date_min),
      endDate: stringOrNull(raw.ended_at ?? raw.end_date ?? raw.date_max),
      issueDate: stringOrNull(raw.create_date ?? raw.date ?? raw.issued_at),
      dueDate: stringOrNull(raw.due_date),
      updatedAt: summary.updatedAt,
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

export function upsertGeneric(sqlite: SqliteDatabase, endpointId: string, raw: JsonRecord): void {
  const summary = summarizeRecord(endpointId, raw);
  sqlite
    .prepare(
      `INSERT INTO generic_resources (
        endpoint_id, source_id, title, status, amount, currency_code, updated_at, visibility_state, raw_json
      ) VALUES (
        @endpointId, @sourceId, @title, @status, @amount, @currencyCode, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      endpointId,
      sourceId: summary.sourceId,
      title: summary.displayName,
      status: summary.status,
      amount: summary.amount,
      currencyCode: summary.currencyCode,
      updatedAt: summary.updatedAt,
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

export function summarizeRecord(endpointId: string, raw: JsonRecord) {
  const recordMoney = money(raw.amount ?? raw.total ?? raw.balance);
  let status = stringOrNull(
    raw.v3_status ??
      raw.ui_status ??
      raw.payment_status ??
      raw.display_status ??
      raw.status ??
      raw.complete,
  );
  if (endpointId === "invoices") status = normalizeInvoiceStatus(raw);
  if (endpointId === "estimates") status = normalizeEstimateStatus(raw);

  return {
    sourceId: sourceId(raw),
    sourceNumber: stringOrNull(
      raw.invoice_number ??
        raw.estimate_number ??
        raw.credit_number ??
        raw.number ??
        raw.code ??
        raw.account_number,
    ),
    displayName:
      stringOrNull(raw.organization) ??
      stringOrNull(raw.vendor) ??
      stringOrNull(raw.name) ??
      stringOrNull(raw.account_name) ??
      stringOrNull(raw.title) ??
      stringOrNull(raw.description) ??
      stringOrNull(raw.invoice_number) ??
      stringOrNull(raw.estimate_number) ??
      `${endpointId}:${sourceId(raw)}`,
    status,
    currencyCode: recordMoney.code ?? stringOrNull(raw.currency_code),
    amount: recordMoney.amount,
    updatedAt: stringOrNull(raw.updated ?? raw.updated_at ?? raw.created_at),
  };
}
