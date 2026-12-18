/**
 * Before-and-after values for the audit trail of financial records (#171).
 *
 * An op that changes a financial record takes a snapshot of it before (`auditSnapshot`) and passes
 * it to `recordAudit` after the change. The result goes in the event's payload as `audit`: what
 * kind of change it was and every accounting field that changed, with its old and new value. A
 * save that changed nothing has no changes, so it can be told apart from a correction.
 *
 * Only the fields named below are kept: amounts, dates, taxes, accounts, client, vendor, status and
 * the record's lines. Never notes, raw JSON, contact details or anything credential-like, so the
 * events hold only what an accountant needs to rebuild the record's figures. The events live in
 * `app_events`, so backups and restores include them; routine pruning skips them (they are kept
 * at least FINANCIAL_AUDIT_RETENTION_DAYS, see src/server/services/auth-store.ts).
 */
import type { DatabaseClient } from "../../db/client";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { describeAudit, readAudit } from "../../shared/audit-changes";
import type {
  AuditAction,
  AuditFieldChange,
  AuditValue,
  RecordAudit,
} from "../../shared/audit-changes";
import { formatMinor } from "../../shared/money";
import { localDateTimeISO } from "../../shared/business";
import { billTaxes } from "../repositories/bill-tax";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { eventActor, userNames } from "../repositories/reports";
import { getResource, isTypedResource } from "../repositories/resources";
import { getTaxPayment } from "../repositories/tax-payments";

type Row = Record<string, unknown>;
export type AuditSnapshot = Record<string, AuditValue>;

/** A list on the record (lines, taxes) and the fields kept for each item. */
type ListSpec = { from: (row: Row) => unknown; fields: readonly string[] };

type Spec = {
  load?: (db: DatabaseClient, sourceId: string) => Row | undefined;
  fields: readonly string[];
  lists?: Record<string, ListSpec>;
};

const DOCUMENT_LINE_FIELDS = [
  "name",
  "description",
  "quantity",
  "unitCostAmount",
  "amount",
  "taxName1",
  "taxRate1",
  "taxAmount1",
  "taxName2",
  "taxRate2",
  "taxAmount2",
] as const;

const lines = (fields: readonly string[], key = "lines"): ListSpec => ({
  from: (row) => row[key],
  fields,
});

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const SPECS: Record<string, Spec> = {
  invoices: {
    fields: [
      "invoiceNumber",
      "clientSourceId",
      "organization",
      "createDate",
      "dueDate",
      "currencyCode",
      "amount",
      "taxTotal",
      "discountValue",
      "discountTotal",
      "depositAmount",
      "status",
      "visibilityState",
    ],
    lists: { lines: lines(DOCUMENT_LINE_FIELDS) },
  },
  invoiceLines: { fields: ["invoiceSourceId", ...DOCUMENT_LINE_FIELDS] },
  estimates: {
    fields: [
      "estimateNumber",
      "clientSourceId",
      "organization",
      "createDate",
      "currencyCode",
      "amount",
      "taxTotal",
      "discountValue",
      "discountTotal",
      "status",
      "accepted",
      "invoiced",
      "visibilityState",
    ],
    lists: { lines: lines(DOCUMENT_LINE_FIELDS) },
  },
  estimateLines: { fields: ["estimateSourceId", ...DOCUMENT_LINE_FIELDS] },
  payments: {
    fields: [
      "invoiceSourceId",
      "clientSourceId",
      "creditNoteSourceId",
      "date",
      "currencyCode",
      "amount",
      "type",
      "visibilityState",
    ],
  },
  creditNotes: {
    fields: [
      "creditNumber",
      "clientSourceId",
      "creditType",
      "date",
      "currencyCode",
      "amount",
      "paidAmount",
      "remainingAmount",
      "status",
      "visibilityState",
    ],
    lists: { lines: lines(DOCUMENT_LINE_FIELDS) },
  },
  creditNoteLines: { fields: ["creditNoteSourceId", ...DOCUMENT_LINE_FIELDS] },
  expenses: {
    fields: [
      "date",
      "vendor",
      "currencyCode",
      "amount",
      "subtotalAmount",
      "categorySourceId",
      "categoryName",
      "accountSourceId",
      "accountName",
      "clientSourceId",
      "projectSourceId",
      "invoiceSourceId",
      "billable",
      "markupPercent",
      "isCogs",
      "status",
      "visibilityState",
    ],
    lists: { taxes: lines(["taxName", "taxPercent", "taxAmount"], "taxes") },
  },
  expenseTaxes: { fields: ["expenseSourceId", "taxName", "taxPercent", "taxAmount"] },
  bills: {
    load: (db, id) => {
      const bill = getResource(db, "bills", id) as Row | undefined;
      if (!bill) return undefined;
      const raw = (parseJson(bill.rawJson) ?? {}) as Row;
      return {
        ...bill,
        category: raw.category ?? null,
        taxes: billTaxes(bill.rawJson).map((t) => ({
          taxName: t.name,
          taxPercent: t.percent,
          taxAmount: formatMinor(t.amountMinor),
        })),
      };
    },
    fields: [
      "billNumber",
      "vendorSourceId",
      "issueDate",
      "dueDate",
      "currencyCode",
      "amount",
      "category",
      "status",
      "visibilityState",
    ],
    lists: {
      lines: lines(["description", "amount"]),
      taxes: lines(["taxName", "taxPercent", "taxAmount"], "taxes"),
    },
  },
  billLines: { fields: ["billSourceId", "description", "amount"] },
  billPayments: {
    fields: [
      "billSourceId",
      "vendorSourceId",
      "date",
      "currencyCode",
      "amount",
      "type",
      "visibilityState",
    ],
  },
  manualJournalEntries: {
    fields: [
      "name",
      "userEnteredDate",
      "currencyCode",
      "totalDebit",
      "totalCredit",
      "visibilityState",
    ],
    lists: {
      lines: {
        from: (row) => parseJson(row.linesJson),
        fields: ["accountSourceId", "subAccountSourceId", "debit", "credit"],
      },
    },
  },
  journalEntryDetails: {
    fields: ["accountSourceId", "subAccountSourceId", "debit", "credit", "date"],
  },
  otherIncomes: {
    fields: [
      "date",
      "sourceName",
      "categoryName",
      "paymentType",
      "currencyCode",
      "amount",
      "visibilityState",
    ],
    lists: {
      taxes: {
        from: (row) => parseJson(row.taxesJson),
        fields: ["name", "taxName", "percent", "taxPercent", "amount", "taxAmount"],
      },
    },
  },
  taxPayments: {
    load: (db, id) => {
      try {
        return getTaxPayment(db, id) as unknown as Row;
      } catch {
        return undefined;
      }
    },
    fields: ["taxName", "date", "currencyCode", "amount", "periodStart", "periodEnd", "reference"],
  },
  timeEntries: {
    fields: [
      "identitySourceId",
      "clientSourceId",
      "projectSourceId",
      "serviceSourceId",
      "taskSourceId",
      "startedAt",
      "duration",
      "billable",
      "billed",
      "invoiceSourceId",
    ],
  },
};
SPECS.otherIncome = SPECS.otherIncomes!;

export function isAuditedResource(resource: string): boolean {
  return Object.hasOwn(SPECS, resource);
}

function auditValue(v: unknown): AuditValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v.trim() === "" ? null : v.trim();
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v;
  // A FreshBooks money value ({ amount, code }).
  if (typeof v === "object" && "amount" in (v as Row)) return auditValue((v as Row).amount);
  return null;
}

/**
 * The record's accounting fields, flattened ("amount", "lines.1.amount"). `undefined` for a type
 * that isn't audited, `null` when the record doesn't exist (before a create, after a delete).
 */
export function auditSnapshot(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null | undefined,
): AuditSnapshot | null | undefined {
  const spec = SPECS[resource];
  if (!spec) return undefined;
  if (!sourceId) return null;
  let row: Row | undefined;
  try {
    row = spec.load
      ? spec.load(db, sourceId)
      : isTypedResource(resource)
        ? (getResource(db, resource, sourceId) as Row | undefined)
        : undefined;
  } catch {
    row = undefined;
  }
  if (!row) return null;
  const out: AuditSnapshot = {};
  for (const f of spec.fields) out[f] = auditValue(row[f]);
  for (const [name, list] of Object.entries(spec.lists ?? {})) {
    const items = list.from(row);
    if (!Array.isArray(items)) continue;
    items.forEach((item, i) => {
      if (!item || typeof item !== "object") return;
      for (const f of list.fields) {
        const v = auditValue((item as Row)[f]);
        if (v !== null) out[`${name}.${i + 1}.${f}`] = v;
      }
    });
  }
  return out;
}

/** Every field whose value differs, in a stable order (the record's fields, then its lists). */
export function diffSnapshots(
  before: AuditSnapshot | null,
  after: AuditSnapshot | null,
): AuditFieldChange[] {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changes: AuditFieldChange[] = [];
  for (const field of keys) {
    const from = before?.[field] ?? null;
    const to = after?.[field] ?? null;
    if (from !== to) changes.push({ field, from, to });
  }
  return changes;
}

const isDeleted = (s: AuditSnapshot | null) => s?.visibilityState === 1;

/** What kind of change this was, from the record's state before and after. */
function inferAction(before: AuditSnapshot | null, after: AuditSnapshot | null): AuditAction {
  if (!before) return "create";
  if (!after || (!isDeleted(before) && isDeleted(after))) return "delete";
  if (isDeleted(before) && !isDeleted(after)) return "restore";
  return "update";
}

/**
 * The `audit` part of an event's payload for a change to `resource`, given its snapshot from
 * before the change: `{ audit }`, or `{}` when the record type isn't audited.
 */
export function recordAudit(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null | undefined,
  before: AuditSnapshot | null | undefined,
  action?: AuditAction,
): { audit?: RecordAudit } {
  if (before === undefined || !sourceId || !isAuditedResource(resource)) return {};
  const after = auditSnapshot(db, resource, sourceId) ?? null;
  return {
    audit: {
      action: action ?? inferAction(before, after),
      resource,
      sourceId: String(sourceId),
      changes: diffSnapshots(before, after),
    },
  };
}

export type RecordHistoryEntry = {
  id: number;
  /** When it happened (ISO 8601, UTC). */
  at: string;
  /** The same moment in the business's timezone: "YYYY-MM-DD HH:MM". */
  localAt: string;
  /** The business's timezone (IANA), which `localAt` is in. */
  timeZone: string;
  type: string;
  action: AuditAction;
  /** Who did it: a team member's name, or "System" for Freshbos itself (webhooks, schedules). */
  actor: string;
  changes: AuditFieldChange[];
  /** The change in one line, as the Audit Log report shows it. */
  summary: string;
};

/** Other names a record type is stored under (the generic API accepts both). */
const ALIASES: Record<string, string[]> = {
  otherIncomes: ["otherIncomes", "otherIncome"],
  otherIncome: ["otherIncomes", "otherIncome"],
};

/** Every audited change to one record, oldest first: replaying them rebuilds each version it had. */
export function recordHistory(
  sqlite: SqliteDatabase,
  db: DatabaseClient,
  resource: string,
  sourceId: string,
): RecordHistoryEntry[] {
  const names = ALIASES[resource] ?? [resource];
  const rows = sqlite
    .prepare(
      `SELECT id, type, payload_json, received_at FROM app_events
       WHERE (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.audit.sourceId') END) = ?
         AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.audit.resource') END) IN (${names.map(() => "?").join(", ")})
       ORDER BY id`,
    )
    .all(sourceId, ...names) as Array<{
    id: number;
    type: string;
    payload_json: string;
    received_at: string;
  }>;
  const people = userNames(db);
  const timeZone = loadReportBusinessInfo(db).timezone || "UTC";
  const out: RecordHistoryEntry[] = [];
  for (const row of rows) {
    const payload = parseJson(row.payload_json);
    const audit = readAudit(payload);
    if (!audit) continue;
    out.push({
      id: Number(row.id),
      at: row.received_at,
      localAt: localDateTimeISO(row.received_at, timeZone),
      timeZone,
      type: row.type,
      action: audit.action,
      actor: eventActor(payload, people),
      changes: audit.changes,
      summary: describeAudit(audit),
    });
  }
  return out;
}

type RecordEventFn = (type: string, source: string, payload: Record<string, unknown>) => void;

/** The prefix of the events that record automatic changes (`audit.payments.create`). */
export const AUTOMATIC_AUDIT_PREFIX = "audit.";

/**
 * The audit trail for changes Freshbos makes by itself: a Stripe or PayPal payment, a recurring
 * invoice or expense, a late fee, a retainer invoice. Call `watch` before changing an existing
 * record and `created` after making one; `record` then writes one `audit.<resource>.<action>`
 * event per record that changed, with `actor` ("System", "Stripe", ...) as who did it. These
 * events are only for the audit trail: no webhooks or notifications are sent for them.
 */
export function trackAutomaticChanges(db: DatabaseClient) {
  const entries: Array<{ resource: string; sourceId: string; before: AuditSnapshot | null }> = [];
  const has = (resource: string, sourceId: string) =>
    entries.some((e) => e.resource === resource && e.sourceId === sourceId);
  return {
    watch(resource: string, sourceId: unknown) {
      const id = sourceId === null || sourceId === undefined ? "" : String(sourceId);
      if (!id || has(resource, id)) return;
      const before = auditSnapshot(db, resource, id);
      if (before !== undefined) entries.push({ resource, sourceId: id, before });
    },
    created(resource: string, sourceId: unknown) {
      const id = sourceId === null || sourceId === undefined ? "" : String(sourceId);
      if (!id || has(resource, id) || !isAuditedResource(resource)) return;
      entries.push({ resource, sourceId: id, before: null });
    },
    record(recordEvent: RecordEventFn | undefined, actor: string, source: string) {
      if (!recordEvent) return;
      for (const e of entries.splice(0)) {
        const { audit } = recordAudit(db, e.resource, e.sourceId, e.before);
        if (!audit || (audit.action === "update" && audit.changes.length === 0)) continue;
        recordEvent(`${AUTOMATIC_AUDIT_PREFIX}${e.resource}.${audit.action}`, source, {
          actor,
          resource: e.resource,
          sourceId: e.sourceId,
          audit,
        });
      }
    },
  };
}
