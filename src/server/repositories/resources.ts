import { and, asc, desc, eq, sql } from "drizzle-orm";
import { assertRecordDeletable, assertRecordUpdatable } from "./reconciliation-lock";
import {
  baselineItemInventory,
  normalizeStockInput,
  normalizeThresholdInput,
  stockFields,
  stockOf,
  syncInvoiceInventory,
} from "./inventory";
import type { DatabaseClient } from "../../db/client";
import {
  accounts,
  bankConnections,
  bankTransactions,
  billLines,
  billPayments,
  bills,
  billVendors,
  businesses,
  businessResources,
  businessSettings,
  checkoutLinks,
  clientContacts,
  clients,
  creditNoteLines,
  creditNotes,
  estimateLines,
  estimates,
  expenseAttachments,
  expenseCategories,
  expenses,
  expenseTaxes,
  files,
  invoiceLines,
  invoicePaymentOptions,
  invoices,
  items,
  journalEntryAccounts,
  journalEntryDetails,
  journalEntrySubAccounts,
  manualJournalEntries,
  memberships,
  onlinePaymentOrders,
  otherIncomes,
  payments,
  projects,
  projectServices,
  recurringProfiles,
  retainers,
  sentEmails,
  serviceRates,
  services,
  sourceRecords,
  tasks,
  taxes,
  timeEntries,
  users,
} from "../../db/schema";
import { sendEmail } from "../services/email-service";
import { getBusinessProfile, readSettings } from "../settings-store";
import { normalizeDocumentLanguage } from "../../shared/document-i18n";
import {
  applyClientRemindersToOpenInvoices,
  lateFeeFromBody,
  lateSettingsForNewInvoice,
  remindersFromBody,
} from "../reminders/config";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import {
  allocateInvoiceCash,
  expenseCost,
  invoiceIncome,
  loadRecoverableExpenseTaxMinor,
  receiptIncome,
} from "./income";
import { addMoney, fromMinor, toMinor } from "../../shared/business";
import { formatUnitCost, lineAmountMinor, normalizeUnitCost } from "../../shared/money";
import {
  compoundTaxLookup,
  computeDocumentMath,
  lineCompounding,
} from "../../shared/document-math";
import { normalizeProposalSections } from "../../shared/rich-text";
import type { ProposalSection } from "../../shared/rich-text";
import { isLateFeeLine } from "../../shared/late-payments";
import {
  copiedSchedule,
  invoicePaymentSchedule,
  normalizePaymentSchedule,
  schedulePayload,
  validatePaymentSchedule,
} from "../../shared/payment-schedule";
import type { PaymentSchedule } from "../../shared/payment-schedule";
import {
  creditRefunds,
  isOverpaymentCreditType,
  OVERPAYMENT_CREDIT_TYPE,
  OVERPAYMENT_INVOICE_KEY,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";
import { validateResourceBody } from "./validation";
import { pickBillTax } from "./bill-tax";
import { assertTransactionUnlocked } from "./lock-date";
import { setExpenseReceipt } from "./files";
import { teamNames } from "./team-names";
import { timeRateResolver, valueUnbilledTime } from "./time-rates";
import {
  currentRetainerPeriod,
  detachTimeEntryFromRetainer,
  isRetainerTime,
  retainerPeriodsWithUsage,
  syncTimeEntryRetainer,
} from "./retainer-usage";
import { summarizeUnbilledTime } from "./reports";
import {
  entryHours,
  isFlatRateProject,
  normalizeBillingMethod,
  timeEntryValue,
} from "../../shared/time-rates";
import { startEndToEntry, timeInvoiceFormat } from "../../shared/time-entry-times";

/** Sum money values in integer minor units (no spread, safe for large arrays). */
const sumMoney = (values: number[]): number =>
  fromMinor(values.reduce((acc, v) => acc + toMinor(v), 0));
import { ensureDefaultChartOfAccounts } from "./chart-of-accounts";
import { normalizeAccountType } from "./ledger";
import { accountRoleSummary, checkedAccountMapping, sameNameAccount } from "./account-mapping";
import { fiscalYearOf, fiscalYearRange } from "../../shared/fiscal-year";

export type ResourceName =
  | "clients"
  | "clientContacts"
  | "sentEmails"
  | "invoices"
  | "invoiceLines"
  | "paymentOptions"
  | "invoicePaymentOptions"
  | "estimates"
  | "estimateLines"
  | "payments"
  | "onlinePaymentOrders"
  | "checkoutLinks"
  | "otherIncomes"
  | "otherIncome"
  | "expenses"
  | "expenseCategories"
  | "expenseTaxes"
  | "expenseAttachments"
  | "files"
  | "items"
  | "taxes"
  | "projects"
  | "projectServices"
  | "services"
  | "serviceRates"
  | "tasks"
  | "timeEntries"
  | "webhookCallbacks"
  | "bills"
  | "billLines"
  | "billPayments"
  | "billVendors"
  | "creditNotes"
  | "creditNoteLines"
  | "journalEntryAccounts"
  | "journalEntrySubAccounts"
  | "journalEntryDetails"
  | "manualJournalEntries"
  | "recurringProfiles"
  | "invoiceProfiles"
  | "retainers"
  | "bankConnections"
  | "bankTransactions"
  | "users"
  | "memberships"
  | "businessMemberships"
  | "businesses"
  | "businessSettings"
  | "accounts";

export type ListResourcesOptions = {
  includeArchived?: boolean;
  includeDeleted?: boolean;
  visibilityState?: number | string | null;
  status?: string | null;
  clientSourceId?: string | null;
  projectSourceId?: string | null;
  invoiceSourceId?: string | null;
  currencyCode?: string | null;
  /** Only rows whose primary date (date / createDate / startedAt / issueDate) is on or after this YYYY-MM-DD. */
  from?: string | null;
  /** Only rows whose primary date is on or before this YYYY-MM-DD. */
  to?: string | null;
  /** Page size. When omitted every matching row is returned (backwards compatible). */
  limit?: number | null;
  /** Rows to skip before the page starts. */
  offset?: number | null;
};

type Body = Record<string, unknown>;

/** The signed-in user performing a write, for audit trails. */
export type ResourceActor = { userSourceId: string; name: string };
export type ResourceWriteOptions = {
  actor?: ResourceActor | null;
  /** send_by_email: files to send with the email (the document's attachments). */
  emailAttachments?: Array<{ filename: string; mediaType: string; bytes: Uint8Array }>;
};

/** Error carrying an HTTP status for the route error handler (e.g. 409 for a refused delete). */
function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** Actor and ISO timestamp fields stamped onto every audit-log entry. */
function auditStamp(actor: ResourceActor | null | undefined, nowIso: string) {
  return {
    actorUserId: actor?.userSourceId ?? null,
    actorName: actor?.name ?? null,
    createdAt: nowIso,
  };
}

const ALL_RESOURCE_NAMES = new Set<string>([
  "clients",
  "clientContacts",
  "sentEmails",
  "invoices",
  "invoiceLines",
  "paymentOptions",
  "invoicePaymentOptions",
  "estimates",
  "estimateLines",
  "payments",
  "onlinePaymentOrders",
  "checkoutLinks",
  "otherIncomes",
  "otherIncome",
  "expenses",
  "expenseCategories",
  "expenseTaxes",
  "expenseAttachments",
  "files",
  "items",
  "taxes",
  "projects",
  "projectServices",
  "services",
  "serviceRates",
  "tasks",
  "timeEntries",
  "webhookCallbacks",
  "bills",
  "billLines",
  "billPayments",
  "billVendors",
  "creditNotes",
  "creditNoteLines",
  "journalEntryAccounts",
  "journalEntrySubAccounts",
  "journalEntryDetails",
  "manualJournalEntries",
  "recurringProfiles",
  "invoiceProfiles",
  "retainers",
  "bankConnections",
  "bankTransactions",
  "users",
  "memberships",
  "businessMemberships",
  "businesses",
  "businessSettings",
  "accounts",
]);

export function isTypedResource(resource: string): resource is ResourceName {
  return ALL_RESOURCE_NAMES.has(resource);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keys that hold credentials. Matched case-insensitively against the end of the key (after dropping `_`/`-`). */
const CREDENTIAL_KEY_RE =
  /(pass|password|passwordhash|hash|salt|secret|apikey|token|accesstoken|accessurl|privatekey|credentials?)$/i;

/**
 * Drops credential-like keys (tokens, access URLs, secrets, password hashes) from a JSON value.
 * Defense in depth for rows whose raw JSON came from an import or a bank provider: live bank
 * credentials live in bank_connection_credentials and are never read here.
 */
export function stripCredentialKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripCredentialKeys(v)) as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (CREDENTIAL_KEY_RE.test(k.replaceAll(/[_-]/g, ""))) continue;
    out[k] = stripCredentialKeys(v);
  }
  return out as T;
}

/** Description and default tax (tax1) of a service, kept in its rawJson. */
function serviceExtras(rawJson: unknown): { description: string; tax1: string | null } {
  const raw = isRecord(rawJson) ? rawJson : {};
  return { description: str(raw.description) ?? "", tax1: str(raw.tax1) };
}

function withSafeRaw<T extends { rawJson?: unknown }>(row: T): T {
  return { ...row, rawJson: stripCredentialKeys(row.rawJson ?? {}) };
}

/** A client language from a request: a supported document language code, or the cleaned value as sent. */
function clientLanguage(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return normalizeDocumentLanguage(value) ?? value.trim().slice(0, 35);
}

/**
 * The account an expense category or tax is mapped to, from a request body: undefined when the
 * body doesn't set it, null to clear it (use the default), else an account of the given type.
 */
function mappedAccountFromBody(
  db: DatabaseClient,
  body: Record<string, unknown>,
  type: "expense" | "liability",
): string | null | undefined {
  const value = body.accountSourceId ?? body.account_source_id;
  if (value === undefined) return undefined;
  try {
    return checkedAccountMapping(db, value, type);
  } catch (err) {
    throw httpError(400, (err as Error).message);
  }
}

/** A tax's Recoverable setting from a request body: undefined (unchanged), null (default) or a boolean. */
function recoverableFromBody(body: Record<string, unknown>): boolean | null | undefined {
  const value = body.recoverable;
  if (value === undefined) return undefined;
  if (value === null || value === "" || value === "default") return null;
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  throw httpError(400, "recoverable must be true, false or null (follow the business setting)");
}

function str(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

function num(value: unknown): number {
  if (isRecord(value) && "amount" in value) {
    const inner = Number(value.amount);
    return Number.isFinite(inner) ? inner : 0;
  }
  const n = typeof value === "string" ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : 0;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

type Deposit = { percent: number; amount: number };

/** The deposit saved on a document: the editor's fields, else a FreshBooks import's (deposit_amount may be { amount, code }). */
function savedDeposit(raw: Record<string, unknown>): Deposit {
  return {
    percent: num(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent),
    amount: num(raw.depositAmount ?? raw.deposit_amount),
  };
}

/** The deposit an invoice or estimate requests, as the editor sends it: a percent of the total (amount worked out
 *  the way the editor shows it) or, without a percent, a fixed amount. Undefined when the body doesn't change it.
 *  The editor shows only a percent, so its 0% clears a percent deposit but leaves a fixed one (from the API or a
 *  FreshBooks import) alone; a body with only depositAmount: 0 clears either. */
function depositFromBody(
  body: Record<string, unknown>,
  total: number,
  prevRaw: Record<string, unknown> = {},
): Deposit | undefined {
  if (body.depositPercent === undefined && body.depositAmount === undefined) return undefined;
  const percent = Math.min(100, Math.max(0, num(body.depositPercent)));
  const amount =
    percent > 0 ? Math.round(total * percent) / 100 : round2(Math.max(0, num(body.depositAmount)));
  if (amount <= 0 && body.depositPercent !== undefined && savedDeposit(prevRaw).percent <= 0)
    return undefined;
  return { percent, amount };
}

/** An update that doesn't mention the deposit keeps a saved percent, against the new total. */
function depositKept(prevRaw: Record<string, unknown>, total: number): Deposit | undefined {
  const { percent } = savedDeposit(prevRaw);
  return percent > 0 ? { percent, amount: Math.round(total * percent) / 100 } : undefined;
}

/** A document's deposit, as fields for a copy of it (duplicate, estimate to invoice). */
function depositCopied(rawJson: unknown): Record<string, unknown> {
  const { percent, amount } = savedDeposit(isRecord(rawJson) ? rawJson : {});
  return percent > 0 ? { depositPercent: percent } : amount > 0 ? { depositAmount: amount } : {};
}

/** A document's payment schedule, as fields for a duplicate issued on `toDate` (see copiedSchedule). */
function scheduleCopied(
  rawJson: unknown,
  fromDate: unknown,
  toDate: string,
): Record<string, unknown> {
  const schedule = copiedSchedule(rawJson, typeof fromDate === "string" ? fromDate : null, toDate);
  return schedule ? { paymentSchedule: schedule } : {};
}

/** Raw JSON fields for a deposit, in the editor's names only: a FreshBooks import's are dropped, since the detail
 *  page and PDF fall back to them. */
function depositRaw(d: Deposit | undefined): Record<string, unknown> {
  if (!d) return {};
  const imported = {
    deposit_percent: undefined,
    deposit_percentage: undefined,
    deposit_amount: undefined,
  };
  return d.amount > 0
    ? { ...imported, depositPercent: d.percent, depositAmount: d.amount }
    : { ...imported, depositPercent: undefined, depositAmount: undefined };
}

/** An invoice's own "allow partial payments" (true / false), or null for the Payment Options default. Raw JSON
 *  fields for it when the body sets it, else {} so an update keeps the saved choice. */
function partialPaymentsRaw(body: Record<string, unknown>): Record<string, unknown> {
  if (!("allowPartialPayments" in body)) return {};
  const v = body.allowPartialPayments;
  return { allowPartialPayments: typeof v === "boolean" ? v : undefined };
}

/** This invoice's own "accept online payments" (FreshBooks: per-invoice online payment options). Raw JSON fields
 *  for it when the body sets it, else {} so an update keeps the saved choice. */
function onlinePaymentsRaw(body: Record<string, unknown>): Record<string, unknown> {
  if (!("onlinePaymentsEnabled" in body)) return {};
  return { onlinePaymentsEnabled: body.onlinePaymentsEnabled !== false };
}

/**
 * The payment schedule a request sets on an invoice: a schedule, null to remove it, or undefined when the body
 * doesn't mention it. Refused (400) when it doesn't add up to the invoice (`baseMinor`: its total without late
 * fees), has fewer than 2 or more than 12 installments, or its dates don't go forward.
 */
function paymentScheduleFromBody(
  body: Record<string, unknown>,
  baseMinor: number,
): PaymentSchedule | null | undefined {
  const key = "paymentSchedule" in body ? "paymentSchedule" : "payment_schedule";
  if (!(key in body)) return undefined;
  const value = body[key];
  if (value === null || value === false || value === "") return null;
  const schedule = normalizePaymentSchedule(value);
  if (!schedule) return null;
  const error = validatePaymentSchedule(schedule, baseMinor);
  if (error) throw httpError(400, error);
  return schedulePayload(schedule);
}

function depositColumns(d: Deposit | undefined): {
  depositPercentage?: string | null;
  depositAmount?: string | null;
} {
  if (!d) return {};
  return {
    depositPercentage: d.amount > 0 && d.percent > 0 ? String(d.percent) : null,
    depositAmount: d.amount > 0 ? fmt2(d.amount) : null,
  };
}

/** Hours for a line's description: up to 2 decimals, no trailing zeros ("1.5", "0.25", "2"). */
function fmtHours(hours: number): string {
  return String(Math.round(hours * 100) / 100);
}

function fmt2(value: unknown): string {
  return round2(num(value)).toFixed(2);
}

/** A project's visibility: 1 deleted, 2 archived (inactive), 0 active. */
function projectVisibility(p: { active: boolean | null; rawJson: unknown }): number {
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  if (Number(raw.vis_state) === 1) return 1;
  return p.active === false ? 2 : 0;
}

/** "fixed_price" / "hourly_rate" from the project type (or an older billing-method value), else null. */
function normalizeProjectType(value: string | null): string | null {
  const v = (value ?? "").toLowerCase();
  if (v === "fixed_price" || v === "flat_rate" || v === "flat") return "fixed_price";
  if (v === "hourly_rate" || v === "hourly" || v === "time_and_materials") return "hourly_rate";
  return null;
}

/**
 * A project's hours budget in seconds (how FreshBooks stores it), from `budget` (seconds) or
 * `budgetHours` / `budget_hours` (hours, what the forms send). Undefined when not sent, null to clear.
 */
function projectBudgetSeconds(body: Body): number | null {
  const hours = body.budgetHours ?? body.budget_hours;
  if (hours !== undefined)
    return str(hours) === null ? null : Math.max(0, Math.round(num(hours) * 3600)) || null;
  if (body.budget !== undefined)
    return str(body.budget) === null ? null : Math.max(0, Math.round(num(body.budget))) || null;
  return null;
}

function moneyObj(amount: unknown, code: string) {
  return { amount: fmt2(amount), code };
}

function fbTimestamp(date = new Date()): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

function unwrapBody(body: Body): Body {
  const wrapperKeys = [
    "client",
    "invoice",
    "estimate",
    "payment",
    "expense",
    "category",
    "item",
    "tax",
    "project",
    "service",
    "service_rate",
    "task",
    "time_entry",
    "bill",
    "billPayment",
    "bill_payment",
    "bill_vendor",
    "vendor",
    "credit_note",
    "creditNote",
    "otherIncome",
    "other_income",
    "profile",
    "retainer",
    "journal_entry_account",
    "journal_entry_detail",
    "manual_journal_entry",
  ];
  for (const key of wrapperKeys) {
    if (isRecord(body[key])) {
      return { ...body, ...(body[key] as Body) };
    }
  }
  return body;
}

function matchesVisibility(
  visState: number | null | undefined,
  opts?: ListResourcesOptions,
  activeFlag?: boolean | null,
): boolean {
  const effectiveVis =
    visState !== undefined && visState !== null ? Number(visState) : activeFlag === false ? 2 : 0;

  if (
    opts?.visibilityState !== undefined &&
    opts?.visibilityState !== null &&
    opts?.visibilityState !== ""
  ) {
    const v = String(opts.visibilityState).toLowerCase();
    if (v === "all") return true;
    if (v === "archived" || v === "2") return effectiveVis === 2;
    if (v === "deleted" || v === "1") return effectiveVis === 1;
    if (v === "active" || v === "0") return effectiveVis === 0;
  }

  if (opts?.includeDeleted && opts?.includeArchived) return true;
  if (opts?.includeArchived) return effectiveVis !== 1;
  if (opts?.includeDeleted) return effectiveVis !== 2;
  return effectiveVis !== 1 && effectiveVis !== 2;
}

function matchesQuery(row: Record<string, unknown>, query?: string): boolean {
  if (!query || !query.trim()) return true;
  const q = query.trim().toLowerCase();
  const searchableKeys = [
    "sourceId",
    "organization",
    "firstName",
    "lastName",
    "email",
    "phone",
    "busPhone",
    "mobPhone",
    "invoiceNumber",
    "estimateNumber",
    "creditNumber",
    "billNumber",
    "profileNumber",
    "sourceNumber",
    "description",
    "notes",
    "note",
    "terms",
    "poNumber",
    "vendor",
    "name",
    "accountName",
    "accountNumber",
    "subAccountName",
    "subAccountNumber",
    "title",
    "category",
    "categoryName",
    "sourceName",
    "sku",
    "type",
    "status",
    "displayStatus",
    "v3Status",
    "uiStatus",
    "paymentStatus",
    "amount",
    "currencyCode",
    "institutionName",
    "merchant",
    "originalFilename",
    "toEmail",
    "subject",
  ];
  for (const key of searchableKeys) {
    const val = row[key];
    if (val !== undefined && val !== null && String(val).toLowerCase().includes(q)) {
      return true;
    }
  }
  return false;
}

function applyCommonFilters<T extends Record<string, unknown>>(
  rows: T[],
  query?: string,
  opts?: ListResourcesOptions,
): T[] {
  return rows.filter((row) => {
    const vis = row.visibilityState as number | null | undefined;
    const active = row.active as boolean | null | undefined;
    if (!matchesVisibility(vis, opts, active)) return false;

    if (opts?.clientSourceId && String(row.clientSourceId ?? "") !== String(opts.clientSourceId)) {
      return false;
    }
    if (
      opts?.projectSourceId &&
      String(row.projectSourceId ?? "") !== String(opts.projectSourceId)
    ) {
      return false;
    }
    if (
      opts?.invoiceSourceId &&
      String(row.invoiceSourceId ?? "") !== String(opts.invoiceSourceId)
    ) {
      return false;
    }
    if (
      opts?.currencyCode &&
      String(row.currencyCode ?? "").toUpperCase() !== String(opts.currencyCode).toUpperCase()
    ) {
      return false;
    }
    if (opts?.status && opts.status !== "all") {
      const target = opts.status.toLowerCase();
      const candidates = [
        row.status,
        row.v3Status,
        row.displayStatus,
        row.uiStatus,
        row.paymentStatus,
        row.billedStatus,
      ]
        .filter(Boolean)
        .map((s) => String(s).toLowerCase());
      if (!candidates.includes(target)) return false;
    }
    return matchesQuery(row, query);
  });
}

function formatInvoiceRow(
  inv: typeof invoices.$inferSelect,
  lines: Array<typeof invoiceLines.$inferSelect>,
  invPayments?: Array<typeof payments.$inferSelect>,
  baseCurrency = "",
) {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const rawLines = Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, unknown>>) : [];

  const normalizedLines =
    lines.length > 0
      ? lines.map((l, idx) => ({
          ...l,
          lineid: Number(l.sourceId) || l.position || idx + 1,
          qty: l.quantity ?? "1",
          unitCost: l.unitCostAmount ?? "0.00",
          unit_cost: {
            amount: formatUnitCost(l.unitCostAmount ?? 0),
            code: l.currencyCode ?? inv.currencyCode ?? baseCurrency,
          },
        }))
      : rawLines.map((l, idx) => {
          const qty = String(l.qty ?? l.quantity ?? "1");
          const unitCostAmt = formatUnitCost(num(l.unit_cost ?? l.unitCost ?? 0));
          const lineAmt =
            l.amount != null
              ? fmt2(l.amount)
              : fromMinor(lineAmountMinor(qty, unitCostAmt)).toFixed(2);
          const r1 = str(l.taxPercent1 ?? l.taxAmount1 ?? l.taxRate1) ?? "0";
          const r2 = str(l.taxPercent2 ?? l.taxAmount2 ?? l.taxRate2) ?? "0";
          const t1 = fmt2((num(lineAmt) * num(r1)) / 100);
          const t2 = fmt2((num(lineAmt) * num(r2)) / 100);
          return {
            id: idx + 1,
            invoiceSourceId: inv.sourceId,
            sourceId: String(l.lineid ?? idx + 1),
            position: idx + 1,
            lineType: String(l.type ?? "0"),
            name: str(l.name),
            description: str(l.description),
            quantity: qty,
            qty,
            unitCostAmount: unitCostAmt,
            unitCost: unitCostAmt,
            unit_cost: { amount: unitCostAmt, code: inv.currencyCode ?? baseCurrency },
            unitCostCurrencyCode: inv.currencyCode ?? baseCurrency,
            amount: lineAmt,
            currencyCode: inv.currencyCode ?? baseCurrency,
            taxName1: str(l.taxName1),
            taxRate1: r1,
            taxAmount1: t1,
            taxName2: str(l.taxName2),
            taxRate2: r2,
            taxAmount2: t2,
            compoundedTax: Boolean(l.compounded_tax),
            modernTimeEntriesJson: Array.isArray(l.modern_time_entries)
              ? l.modern_time_entries
              : [],
            expenseSourceId: l.expenseid && Number(l.expenseid) > 0 ? String(l.expenseid) : null,
            itemSourceId: null,
            taskSourceId: l.taskno ? String(l.taskno) : null,
            updatedAt: inv.updatedAt,
            rawJson: l,
          };
        });

  const taxTotalNum = sumMoney(
    normalizedLines.flatMap((l) => [num(l.taxAmount1), num(l.taxAmount2)]),
  );
  const amountNum = num(inv.amount);
  const paidNum =
    invPayments !== undefined
      ? invPayments
          .filter((p) => (p.visibilityState ?? 0) !== 1)
          .reduce((s, p) => s + num(p.amount), 0)
      : num(inv.paidAmount ?? amountNum - num(inv.outstanding));
  const outstandingNum =
    inv.outstanding !== null && inv.outstanding !== undefined
      ? num(inv.outstanding)
      : Math.max(0, round2(amountNum - paidNum));

  const v3Status = inv.v3Status || inv.status || "draft";
  const displayStatus = inv.displayStatus || (v3Status === "draft" ? "draft" : "sent");
  const paymentStatus =
    inv.paymentStatus ||
    (outstandingNum <= 0 && amountNum > 0 ? "paid" : paidNum > 0 ? "partial" : "unpaid");

  const projectRef = raw.projectSourceId ?? raw.project_id ?? raw.projectid;
  return {
    ...inv,
    projectSourceId:
      projectRef !== undefined && projectRef !== null && projectRef !== "" && projectRef !== 0
        ? String(projectRef)
        : null,
    status: inv.status || v3Status,
    v3Status,
    displayStatus,
    paymentStatus,
    amount: fmt2(amountNum),
    paidAmount: fmt2(paidNum),
    netPaidAmount: fmt2(inv.netPaidAmount ?? paidNum),
    outstanding: fmt2(outstandingNum),
    discountTotal: fmt2(inv.discountTotal ?? 0),
    taxTotal: fmt2(taxTotalNum),
    currencyCode: inv.currencyCode || baseCurrency,
    lines: normalizedLines,
    ...(invPayments !== undefined ? { payments: invPayments } : {}),
  };
}

function formatEstimateRow(
  est: typeof estimates.$inferSelect,
  lines: Array<typeof estimateLines.$inferSelect>,
  baseCurrency = "",
) {
  const raw = isRecord(est.rawJson) ? est.rawJson : {};
  const rawLines = Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, unknown>>) : [];

  const normalizedLines =
    lines.length > 0
      ? lines.map((l, idx) => ({
          ...l,
          lineid: Number(l.sourceId) || l.position || idx + 1,
          qty: l.quantity ?? "1",
          unitCost: l.unitCostAmount ?? "0.00",
          unit_cost: {
            amount: formatUnitCost(l.unitCostAmount ?? 0),
            code: l.currencyCode ?? est.currencyCode ?? baseCurrency,
          },
        }))
      : rawLines.map((l, idx) => {
          const qty = String(l.qty ?? l.quantity ?? "1");
          const unitCostAmt = formatUnitCost(num(l.unit_cost ?? l.unitCost ?? 0));
          const lineAmt =
            l.amount != null
              ? fmt2(l.amount)
              : fromMinor(lineAmountMinor(qty, unitCostAmt)).toFixed(2);
          const r1 = str(l.taxPercent1 ?? l.taxAmount1 ?? l.taxRate1) ?? "0";
          const r2 = str(l.taxPercent2 ?? l.taxAmount2 ?? l.taxRate2) ?? "0";
          const t1 = fmt2((num(lineAmt) * num(r1)) / 100);
          const t2 = fmt2((num(lineAmt) * num(r2)) / 100);
          return {
            id: idx + 1,
            estimateSourceId: est.sourceId,
            sourceId: String(l.lineid ?? idx + 1),
            position: idx + 1,
            lineType: String(l.type ?? "0"),
            name: str(l.name),
            description: str(l.description),
            quantity: qty,
            qty,
            unitCostAmount: unitCostAmt,
            unitCost: unitCostAmt,
            unit_cost: { amount: unitCostAmt, code: est.currencyCode ?? baseCurrency },
            unitCostCurrencyCode: est.currencyCode ?? baseCurrency,
            amount: lineAmt,
            currencyCode: est.currencyCode ?? baseCurrency,
            taxName1: str(l.taxName1),
            taxRate1: r1,
            taxAmount1: t1,
            taxName2: str(l.taxName2),
            taxRate2: r2,
            taxAmount2: t2,
            compoundedTax: Boolean(l.compounded_tax),
            itemSourceId: null,
            taskSourceId: l.taskid ? String(l.taskid) : null,
            rawJson: l,
          };
        });

  const taxTotalNum = sumMoney(
    normalizedLines.flatMap((l) => [num(l.taxAmount1), num(l.taxAmount2)]),
  );
  const uiStatus = est.uiStatus || est.v3Status || est.status || "draft";

  return {
    ...est,
    status: est.status || uiStatus,
    uiStatus,
    v3Status: est.v3Status || uiStatus,
    displayStatus: est.displayStatus || (uiStatus === "draft" ? "draft" : "sent"),
    amount: fmt2(est.amount ?? 0),
    discountTotal: fmt2(est.discountTotal ?? 0),
    taxTotal: fmt2(taxTotalNum),
    currencyCode: est.currencyCode || baseCurrency,
    lines: normalizedLines,
  };
}

/** Primary calendar date of a listed row, used by the from/to filters. */
function rowDate(row: Record<string, unknown>): string | null {
  for (const key of [
    "date",
    "createDate",
    "startedAt",
    "startDate",
    "issueDate",
    "userEnteredDate",
  ]) {
    const v = row[key];
    if (typeof v === "string" && v.length >= 10) return v.slice(0, 10);
  }
  return null;
}

export function listResources(
  db: DatabaseClient,
  resource: ResourceName,
  query?: string,
  opts?: ListResourcesOptions,
) {
  const rows = listResourcesUnpaged(db, resource, query, opts) as unknown;
  if (!Array.isArray(rows)) return rows as ReturnType<typeof listResourcesUnpaged>;
  let out = rows as Array<Record<string, unknown>>;
  const from = opts?.from?.slice(0, 10);
  const to = opts?.to?.slice(0, 10);
  if (from || to) {
    out = out.filter((r) => {
      const d = rowDate(r);
      if (!d) return false;
      return (!from || d >= from) && (!to || d <= to);
    });
  }
  const offset = Math.max(0, Math.floor(Number(opts?.offset ?? 0)) || 0);
  const limit = opts?.limit != null ? Math.max(0, Math.floor(Number(opts.limit)) || 0) : undefined;
  if (offset || limit !== undefined)
    out = out.slice(offset, limit !== undefined ? offset + limit : undefined);
  return out as unknown as ReturnType<typeof listResourcesUnpaged>;
}

function listResourcesUnpaged(
  db: DatabaseClient,
  resource: ResourceName,
  query?: string,
  opts?: ListResourcesOptions,
) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  switch (resource) {
    case "clients": {
      const rows = db
        .select()
        .from(clients)
        .orderBy(desc(clients.updatedAt), desc(clients.id))
        .all();
      const allContacts = db.select().from(clientContacts).all();
      const byClient = new Map<string, Array<typeof clientContacts.$inferSelect>>();
      for (const ct of allContacts) {
        const list = byClient.get(ct.clientSourceId) ?? [];
        list.push(ct);
        byClient.set(ct.clientSourceId, list);
      }
      const enriched = rows.map((r) => ({
        ...r,
        contacts: byClient.get(r.sourceId) ?? [],
      }));
      return applyCommonFilters(enriched, query, opts);
    }

    case "clientContacts": {
      const rows = db.select().from(clientContacts).orderBy(desc(clientContacts.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "sentEmails": {
      const rows = db
        .select()
        .from(sentEmails)
        .orderBy(desc(sentEmails.sentAt), desc(sentEmails.id))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "invoices": {
      const rows = db
        .select()
        .from(invoices)
        .orderBy(desc(invoices.createDate), desc(invoices.id))
        .all();
      const allLines = db
        .select()
        .from(invoiceLines)
        .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
        .all();
      const linesByInv = new Map<string, Array<typeof invoiceLines.$inferSelect>>();
      for (const line of allLines) {
        const arr = linesByInv.get(line.invoiceSourceId) ?? [];
        arr.push(line);
        linesByInv.set(line.invoiceSourceId, arr);
      }
      const formatted = rows.map((inv) =>
        formatInvoiceRow(inv, linesByInv.get(inv.sourceId) ?? [], undefined, baseCurrency),
      );
      return applyCommonFilters(formatted, query, opts);
    }

    case "invoiceLines": {
      const rows = db
        .select()
        .from(invoiceLines)
        .orderBy(asc(invoiceLines.invoiceSourceId), asc(invoiceLines.position))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "paymentOptions":
    case "invoicePaymentOptions": {
      const rows = db
        .select()
        .from(invoicePaymentOptions)
        .orderBy(desc(invoicePaymentOptions.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, sourceId: r.invoiceSourceId })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "estimates": {
      const rows = db
        .select()
        .from(estimates)
        .orderBy(desc(estimates.createDate), desc(estimates.id))
        .all();
      const allLines = db
        .select()
        .from(estimateLines)
        .orderBy(asc(estimateLines.position), asc(estimateLines.id))
        .all();
      const linesByEst = new Map<string, Array<typeof estimateLines.$inferSelect>>();
      for (const line of allLines) {
        const arr = linesByEst.get(line.estimateSourceId) ?? [];
        arr.push(line);
        linesByEst.set(line.estimateSourceId, arr);
      }
      const formatted = rows.map((est) =>
        formatEstimateRow(est, linesByEst.get(est.sourceId) ?? [], baseCurrency),
      );
      return applyCommonFilters(formatted, query, opts);
    }

    case "estimateLines": {
      const rows = db
        .select()
        .from(estimateLines)
        .orderBy(asc(estimateLines.estimateSourceId), asc(estimateLines.position))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "payments": {
      const rows = db.select().from(payments).orderBy(desc(payments.date), desc(payments.id)).all();
      return applyCommonFilters(rows, query, opts);
    }

    case "onlinePaymentOrders": {
      const rows = db
        .select()
        .from(onlinePaymentOrders)
        .orderBy(desc(onlinePaymentOrders.transactionDate), desc(onlinePaymentOrders.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.chargeId ?? r.gateway ?? r.sourceId,
          issueDate: r.transactionDate,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "checkoutLinks": {
      const rows = db
        .select()
        .from(checkoutLinks)
        .orderBy(desc(checkoutLinks.createdAt), desc(checkoutLinks.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          status: r.active ? "active" : "inactive",
        })),
        query,
        opts,
      );
    }

    case "otherIncome":
    case "otherIncomes": {
      const rows = db
        .select()
        .from(otherIncomes)
        .orderBy(desc(otherIncomes.date), desc(otherIncomes.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.sourceName || r.categoryName || r.note || "Other Income",
          issueDate: r.date,
          type: r.paymentType,
        })),
        query,
        opts,
      );
    }

    case "expenses": {
      const rows = db.select().from(expenses).orderBy(desc(expenses.date), desc(expenses.id)).all();
      const cats = db.select().from(expenseCategories).all();
      const catById = new Map(cats.map((c) => [c.sourceId, c]));
      const enriched = rows.map((e) => {
        const cat = e.categorySourceId ? catById.get(e.categorySourceId) : undefined;
        return {
          ...e,
          categoryName: cat?.category ?? null,
          category_name: cat?.category ?? null,
          category: cat ?? null,
        };
      });
      return applyCommonFilters(enriched, query, opts);
    }

    case "expenseCategories": {
      const rows = db
        .select()
        .from(expenseCategories)
        .orderBy(asc(expenseCategories.category))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.category,
          name: r.category,
        })),
        query,
        opts,
      );
    }

    case "expenseTaxes": {
      const rows = db.select().from(expenseTaxes).orderBy(desc(expenseTaxes.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, sourceId: `${r.expenseSourceId}:${r.slot}` })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "expenseAttachments": {
      const rows = db.select().from(expenseAttachments).orderBy(desc(expenseAttachments.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "files": {
      const rows = db.select().from(files).orderBy(desc(files.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.originalFilename ?? r.sourceFilename ?? r.sourceId,
          status: r.storageStatus,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "items": {
      const rows = db.select().from(items).orderBy(desc(items.updatedAt), desc(items.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          ...stockFields(r),
          title: r.name || r.description || r.sourceId,
          amount: r.unitCostAmount,
          currencyCode: r.unitCostCurrencyCode || baseCurrency,
          qty: r.quantity ?? "1",
        })),
        query,
        opts,
      );
    }

    case "taxes": {
      const rows = db.select().from(taxes).orderBy(asc(taxes.name), asc(taxes.id)).all();
      const recoverableDefault = loadReportBusinessInfo(db).expenseTaxRecoverable;
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          sourceNumber: r.number,
          rate: r.amount,
          // What a tax with no Recoverable setting of its own follows.
          recoverableDefault,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "projects": {
      const rows = db
        .select()
        .from(projects)
        .orderBy(desc(projects.updatedAt), desc(projects.id))
        .all();
      const unbilled = valueUnbilledTime(db).byProject;
      const projSvcs = db.select().from(projectServices).all();
      const svcsByProj = new Map<string, Array<typeof projectServices.$inferSelect>>();
      for (const ps of projSvcs) {
        const list = svcsByProj.get(ps.projectSourceId) ?? [];
        list.push(ps);
        svcsByProj.set(ps.projectSourceId, list);
      }
      const names = projectNames(db);
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          ...names(r),
          amount: r.fixedPriceAmount ?? r.flatRate ?? r.rateAmount ?? r.billedAmount ?? "0.00",
          currencyCode: baseCurrency,
          status: r.complete
            ? "complete"
            : r.active === false
              ? "archived"
              : r.billedStatus || "active",
          type: r.projectType,
          // 1 = deleted (restorable), 2 = archived, like other records.
          visibilityState: projectVisibility(r),
          // Valued with the shared rate rule, as the dashboard and generate_invoice do.
          unbilledSeconds: unbilled.get(r.sourceId)?.seconds ?? 0,
          unbilledAmount: unbilled.get(r.sourceId)?.amount ?? 0,
          services: svcsByProj.get(r.sourceId) ?? [],
        })),
        query,
        opts,
      );
    }

    case "projectServices": {
      const rows = db.select().from(projectServices).orderBy(asc(projectServices.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, sourceId: `${r.projectSourceId}:${r.serviceSourceId}` })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "services": {
      const rows = db.select().from(services).orderBy(asc(services.name), asc(services.id)).all();
      const rates = db.select().from(serviceRates).all();
      const rateBySvc = new Map(rates.map((rt) => [rt.serviceSourceId, rt]));
      return applyCommonFilters(
        rows.map((r) => {
          const rt = rateBySvc.get(r.sourceId);
          return {
            ...r,
            ...serviceExtras(r.rawJson),
            title: r.name,
            rate: rt?.amount ?? "0.00",
            amount: rt?.amount ?? "0.00",
            currencyCode: rt?.currencyCode ?? baseCurrency,
          };
        }),
        query,
        opts,
      );
    }

    case "serviceRates": {
      const rows = db.select().from(serviceRates).orderBy(asc(serviceRates.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          sourceId: r.serviceSourceId,
          rate: r.amount,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "tasks": {
      const rows = db.select().from(tasks).orderBy(asc(tasks.name), asc(tasks.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          rate: r.rateAmount,
          amount: r.rateAmount,
          currencyCode: baseCurrency,
        })),
        query,
        opts,
      );
    }

    case "timeEntries": {
      const rows = db
        .select()
        .from(timeEntries)
        .orderBy(desc(timeEntries.startedAt), desc(timeEntries.id))
        .all();
      const names = timeEntryNames(db);
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          ...names(r),
          title: r.note || "Time Entry",
          issueDate: r.startedAt ? r.startedAt.slice(0, 10) : null,
          startDate: r.startedAt,
          status: r.billed
            ? "billed"
            : !r.isLogged && r.activeTimer
              ? "running"
              : r.billable === false
                ? "non-billable"
                : "unbilled",
          visibilityState: 0,
        })),
        query,
        opts,
      );
    }

    case "bills": {
      const rows = db.select().from(bills).orderBy(desc(bills.issueDate), desc(bills.id)).all();
      const lines = db.select().from(billLines).all();
      const linesByBill = new Map<string, Array<typeof billLines.$inferSelect>>();
      for (const l of lines) {
        const list = linesByBill.get(l.billSourceId) ?? [];
        list.push(l);
        linesByBill.set(l.billSourceId, list);
      }
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.billNumber || r.notes || `Bill ${r.sourceId}`,
          sourceNumber: r.billNumber,
          balance: r.outstandingAmount,
          lines: linesByBill.get(r.sourceId) ?? [],
        })),
        query,
        opts,
      );
    }

    case "billLines": {
      const rows = db.select().from(billLines).orderBy(asc(billLines.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "billPayments": {
      const rows = db
        .select()
        .from(billPayments)
        .orderBy(desc(billPayments.date), desc(billPayments.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.note || r.type || "Bill Payment",
          issueDate: r.date,
        })),
        query,
        opts,
      );
    }

    case "billVendors": {
      const rows = db
        .select()
        .from(billVendors)
        .orderBy(asc(billVendors.name), desc(billVendors.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          organization: r.name,
        })),
        query,
        opts,
      );
    }

    case "creditNotes": {
      const rows = db
        .select()
        .from(creditNotes)
        .orderBy(desc(creditNotes.date), desc(creditNotes.id))
        .all();
      const lines = db.select().from(creditNoteLines).all();
      const linesByCredit = new Map<string, Array<typeof creditNoteLines.$inferSelect>>();
      for (const l of lines) {
        const list = linesByCredit.get(l.creditNoteSourceId) ?? [];
        list.push(l);
        linesByCredit.set(l.creditNoteSourceId, list);
      }
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.description || r.creditNumber || r.sourceId,
          sourceNumber: r.creditNumber,
          issueDate: r.date,
          balance: r.remainingAmount,
          lines: linesByCredit.get(r.sourceId) ?? [],
        })),
        query,
        opts,
      );
    }

    case "creditNoteLines": {
      const rows = db.select().from(creditNoteLines).orderBy(asc(creditNoteLines.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "journalEntryAccounts": {
      ensureDefaultChartOfAccounts(db, loadReportBusinessInfo(db).baseCurrency);
      const rows = db
        .select()
        .from(journalEntryAccounts)
        .orderBy(asc(journalEntryAccounts.accountNumber), asc(journalEntryAccounts.id))
        .all();
      const subs = db
        .select()
        .from(journalEntrySubAccounts)
        .orderBy(asc(journalEntrySubAccounts.subAccountNumber), asc(journalEntrySubAccounts.id))
        .all();
      const subsByParent = new Map<string, Array<typeof journalEntrySubAccounts.$inferSelect>>();
      for (const sub of subs) {
        if (!sub.parentAccountSourceId) continue;
        const list = subsByParent.get(sub.parentAccountSourceId) ?? [];
        list.push(sub);
        subsByParent.set(sub.parentAccountSourceId, list);
      }
      // Which posting roles each account is the default for, and which it also fits (when several
      // accounts fit a role the Chart of Accounts warns that the choice is ambiguous).
      const roleDefault = new Map<string, string[]>();
      const roleAlsoFits = new Map<string, string[]>();
      for (const r of accountRoleSummary(db)) {
        r.candidates.forEach((c, i) => {
          const into = i === 0 ? roleDefault : roleAlsoFits;
          into.set(c.sourceId, [...(into.get(c.sourceId) ?? []), r.label]);
        });
      }
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.accountName || r.name,
          sourceNumber: r.accountNumber,
          type: r.accountType,
          amount: r.balance,
          subAccounts: subsByParent.get(r.sourceId) ?? [],
          defaultFor: roleDefault.get(r.sourceId) ?? [],
          alsoFits: roleAlsoFits.get(r.sourceId) ?? [],
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "journalEntrySubAccounts": {
      const rows = db
        .select()
        .from(journalEntrySubAccounts)
        .orderBy(asc(journalEntrySubAccounts.subAccountNumber), asc(journalEntrySubAccounts.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          sourceNumber: r.subAccountNumber,
          type: r.accountType,
          amount: r.balance,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "journalEntryDetails": {
      const rows = db
        .select()
        .from(journalEntryDetails)
        .orderBy(desc(journalEntryDetails.userEnteredDate), desc(journalEntryDetails.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name || r.description || r.accountName,
          sourceNumber: r.accountNumber,
          issueDate: r.userEnteredDate,
          type: r.detailType,
          amount: r.debitAmount ?? r.creditAmount ?? r.balance,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "manualJournalEntries": {
      const rows = db
        .select()
        .from(manualJournalEntries)
        .orderBy(desc(manualJournalEntries.userEnteredDate), desc(manualJournalEntries.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name || r.description || r.sourceId,
          issueDate: r.userEnteredDate,
          amount: r.totalDebit,
        })),
        query,
        opts,
      );
    }

    case "invoiceProfiles":
    case "recurringProfiles": {
      const rows = db
        .select()
        .from(recurringProfiles)
        .orderBy(desc(recurringProfiles.createDate), desc(recurringProfiles.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.description || r.profileNumber || r.sourceId,
          sourceNumber: r.profileNumber,
          issueDate: r.createDate,
          dueDate: r.nextDate,
        })),
        query,
        opts,
      );
    }

    case "retainers": {
      const rows = db
        .select()
        .from(retainers)
        .orderBy(desc(retainers.startDate), desc(retainers.id))
        .all();
      // Each retainer's current period and what it has drawn down (src/server/repositories/retainer-usage.ts).
      const periods = retainerPeriodsWithUsage(db, businessToday(loadReportBusinessInfo(db)));
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          issueDate: r.startDate,
          dueDate: r.nextIssueDate,
          currentPeriod: currentRetainerPeriod(periods.get(r.sourceId)),
        })),
        query,
        opts,
      );
    }

    case "bankConnections": {
      const rows = db.select().from(bankConnections).orderBy(asc(bankConnections.id)).all();
      return applyCommonFilters(
        rows.map(withSafeRaw).map((r) => ({
          ...r,
          title: r.accountName || r.institutionName,
          amount: r.balance,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "bankTransactions": {
      const rows = db
        .select()
        .from(bankTransactions)
        .orderBy(desc(bankTransactions.date), desc(bankTransactions.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.merchant || r.description,
          issueDate: r.date,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "users": {
      const rows = db.select().from(users).orderBy(asc(users.id)).all();
      return applyCommonFilters(
        rows.map(withSafeRaw).map((r) => ({
          ...r,
          title: [r.firstName, r.lastName].filter(Boolean).join(" ") || r.email || r.sourceId,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "businessMemberships":
    case "memberships": {
      const rows = db.select().from(memberships).orderBy(asc(memberships.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          sourceId: String(r.id),
          title: r.role || "owner",
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "businesses": {
      const rows = db.select().from(businesses).orderBy(asc(businesses.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, title: r.name })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "businessSettings": {
      const rows = db.select().from(businessSettings).orderBy(asc(businessSettings.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          sourceId: r.businessSourceId ?? String(r.id),
          title: r.companyName,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "accounts": {
      const rows = db.select().from(accounts).orderBy(asc(accounts.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, title: r.name })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    default: {
      const rows = db
        .select()
        .from(businessResources)
        .where(eq(businessResources.endpointId, resource))
        .orderBy(desc(businessResources.updatedAt))
        .all();
      return applyCommonFilters(rows, query, opts);
    }
  }
}

/** Client display names by source id (organization, else contact name, else email), loaded once. */
function clientNameLookup(db: DatabaseClient) {
  let clientNames: Map<string, string> | null = null;
  return (id: string | null | undefined): string | null => {
    if (!id) return null;
    clientNames ??= new Map(
      db
        .select({
          sourceId: clients.sourceId,
          organization: clients.organization,
          firstName: clients.firstName,
          lastName: clients.lastName,
          email: clients.email,
        })
        .from(clients)
        .all()
        .map((c) => [
          c.sourceId,
          c.organization ||
            [c.firstName, c.lastName].filter(Boolean).join(" ") ||
            c.email ||
            c.sourceId,
        ]),
    );
    return clientNames.get(id) ?? null;
  };
}

/**
 * The project, client and team member names a time entry is listed with. They travel with the entry
 * so a member still sees them when the project isn't in their own project list (an employee taken off
 * a project keeps their time on it), and so a project manager without Team Members access sees who
 * logged the time. `clientName` is the entry's client, or else its project's.
 */
function timeEntryNames(db: DatabaseClient) {
  const projectById = new Map(
    db
      .select({
        sourceId: projects.sourceId,
        title: projects.title,
        clientSourceId: projects.clientSourceId,
        internal: projects.internal,
      })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const clientName = clientNameLookup(db);
  let team: ReturnType<typeof teamNames> | null = null;
  return (entry: {
    projectSourceId: string | null;
    clientSourceId: string | null;
    identitySourceId?: string | null;
  }) => {
    const project = entry.projectSourceId ? projectById.get(entry.projectSourceId) : undefined;
    const clientId = entry.clientSourceId || project?.clientSourceId || null;
    team ??= teamNames(db);
    return {
      projectName: project?.title ?? null,
      projectClientSourceId: project?.clientSourceId ?? null,
      projectInternal: Boolean(project?.internal),
      clientName: clientName(clientId),
      memberName: team.nameOf(entry.identitySourceId),
    };
  };
}

/** Names a project is listed with: its client, its manager and its team (names only). */
function projectNames(db: DatabaseClient) {
  const clientName = clientNameLookup(db);
  const team = teamNames(db);
  return (p: {
    sourceId: string;
    clientSourceId: string | null;
    projectManagerId: string | null;
  }) => ({
    clientName: clientName(p.clientSourceId),
    projectManagerName: team.nameOf(p.projectManagerId),
    team: team.teamOf(p.sourceId, p.projectManagerId),
  });
}

export function getResource(db: DatabaseClient, resource: ResourceName, sourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  switch (resource) {
    case "clients": {
      const client = db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
      if (!client) return undefined;
      const contacts = db
        .select()
        .from(clientContacts)
        .where(eq(clientContacts.clientSourceId, sourceId))
        .all();
      return { ...client, contacts };
    }
    case "clientContacts":
      return db.select().from(clientContacts).where(eq(clientContacts.sourceId, sourceId)).get();
    case "sentEmails":
      return db.select().from(sentEmails).where(eq(sentEmails.sourceId, sourceId)).get();
    case "invoices": {
      const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
      if (!inv) return undefined;
      const lines = db
        .select()
        .from(invoiceLines)
        .where(eq(invoiceLines.invoiceSourceId, sourceId))
        .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
        .all();
      const invPayments = db
        .select()
        .from(payments)
        .where(
          and(eq(payments.invoiceSourceId, sourceId), sql`${payments.visibilityState} IS NOT 1`),
        )
        .orderBy(desc(payments.date), desc(payments.id))
        .all();
      return formatInvoiceRow(inv, lines, invPayments, baseCurrency);
    }
    case "invoiceLines":
      return db.select().from(invoiceLines).where(eq(invoiceLines.sourceId, sourceId)).get();
    case "paymentOptions":
    case "invoicePaymentOptions": {
      const cleanId = sourceId.replace(/^invoices:/, "");
      return db
        .select()
        .from(invoicePaymentOptions)
        .where(eq(invoicePaymentOptions.invoiceSourceId, cleanId))
        .get();
    }
    case "estimates": {
      const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
      if (!est) return undefined;
      const lines = db
        .select()
        .from(estimateLines)
        .where(eq(estimateLines.estimateSourceId, sourceId))
        .orderBy(asc(estimateLines.position), asc(estimateLines.id))
        .all();
      return formatEstimateRow(est, lines, baseCurrency);
    }
    case "estimateLines":
      return db.select().from(estimateLines).where(eq(estimateLines.sourceId, sourceId)).get();
    case "payments":
      return db.select().from(payments).where(eq(payments.sourceId, sourceId)).get();
    case "onlinePaymentOrders":
      return db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, sourceId))
        .get();
    case "checkoutLinks":
      return db.select().from(checkoutLinks).where(eq(checkoutLinks.sourceId, sourceId)).get();
    case "otherIncome":
    case "otherIncomes":
      return db.select().from(otherIncomes).where(eq(otherIncomes.sourceId, sourceId)).get();
    case "expenses": {
      const exp = db.select().from(expenses).where(eq(expenses.sourceId, sourceId)).get();
      if (!exp) return undefined;
      const category = exp.categorySourceId
        ? db
            .select()
            .from(expenseCategories)
            .where(eq(expenseCategories.sourceId, exp.categorySourceId))
            .get()
        : undefined;
      const taxesRows = db
        .select()
        .from(expenseTaxes)
        .where(eq(expenseTaxes.expenseSourceId, sourceId))
        .orderBy(asc(expenseTaxes.slot))
        .all();
      const attachments = db
        .select()
        .from(expenseAttachments)
        .where(eq(expenseAttachments.expenseSourceId, sourceId))
        .all();
      // The stored amount is the total paid; the subtotal is what is left after the expense's taxes.
      const taxMinor = taxesRows.reduce((s, t) => s + toMinor(num(t.taxAmount)), 0);
      return {
        ...exp,
        subtotalAmount: fromMinor(toMinor(num(exp.amount)) - taxMinor).toFixed(2),
        categoryName: category?.category ?? null,
        category_name: category?.category ?? null,
        category: category ?? null,
        taxes: taxesRows,
        attachments,
      };
    }
    case "expenseCategories":
      return db
        .select()
        .from(expenseCategories)
        .where(eq(expenseCategories.sourceId, sourceId))
        .get();
    case "expenseAttachments":
      return db
        .select()
        .from(expenseAttachments)
        .where(eq(expenseAttachments.sourceId, sourceId))
        .get();
    case "files":
      return db.select().from(files).where(eq(files.sourceId, sourceId)).get();
    case "items": {
      const item = db.select().from(items).where(eq(items.sourceId, sourceId)).get();
      if (!item) return undefined;
      return {
        ...item,
        ...stockFields(item),
        title: item.name || item.description || item.sourceId,
        amount: item.unitCostAmount,
        currencyCode: item.unitCostCurrencyCode || baseCurrency,
      };
    }
    case "taxes":
      return db.select().from(taxes).where(eq(taxes.sourceId, sourceId)).get();
    case "projects": {
      const proj = db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
      if (!proj) return undefined;
      const unbilled = valueUnbilledTime(db, (te) => te.projectSourceId === sourceId).byProject.get(
        sourceId,
      );
      const projServices = db
        .select()
        .from(projectServices)
        .where(eq(projectServices.projectSourceId, sourceId))
        .all();
      return {
        ...proj,
        ...projectNames(db)(proj),
        amount:
          proj.fixedPriceAmount ?? proj.flatRate ?? proj.rateAmount ?? proj.billedAmount ?? "0.00",
        status: proj.complete
          ? "complete"
          : proj.active === false
            ? "archived"
            : proj.billedStatus || "active",
        visibilityState: projectVisibility(proj),
        unbilledSeconds: unbilled?.seconds ?? 0,
        unbilledAmount: unbilled?.amount ?? 0,
        services: projServices,
      };
    }
    case "services": {
      const svc = db.select().from(services).where(eq(services.sourceId, sourceId)).get();
      if (!svc) return undefined;
      const rateRow = db
        .select()
        .from(serviceRates)
        .where(eq(serviceRates.serviceSourceId, sourceId))
        .get();
      return {
        ...svc,
        ...serviceExtras(svc.rawJson),
        title: svc.name,
        rate: rateRow?.amount ?? "0.00",
        amount: rateRow?.amount ?? "0.00",
        currencyCode: rateRow?.currencyCode ?? baseCurrency,
      };
    }
    case "serviceRates": {
      const cleanId = sourceId.replace(/^services:/, "");
      return db.select().from(serviceRates).where(eq(serviceRates.serviceSourceId, cleanId)).get();
    }
    case "tasks": {
      const task = db.select().from(tasks).where(eq(tasks.sourceId, sourceId)).get();
      if (!task) return undefined;
      return {
        ...task,
        title: task.name,
        rate: task.rateAmount,
        amount: task.rateAmount,
        currencyCode: baseCurrency,
      };
    }
    case "timeEntries": {
      const entry = db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get();
      return entry ? { ...entry, ...timeEntryNames(db)(entry) } : undefined;
    }
    case "bills": {
      const bill = db.select().from(bills).where(eq(bills.sourceId, sourceId)).get();
      if (!bill) return undefined;
      const lines = db.select().from(billLines).where(eq(billLines.billSourceId, sourceId)).all();
      const bPayments = db
        .select()
        .from(billPayments)
        .where(eq(billPayments.billSourceId, sourceId))
        .all();
      return { ...bill, lines, payments: bPayments };
    }
    case "billPayments":
      return db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
    case "billVendors":
      return db.select().from(billVendors).where(eq(billVendors.sourceId, sourceId)).get();
    case "creditNotes": {
      const cn = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (!cn) return undefined;
      const lines = db
        .select()
        .from(creditNoteLines)
        .where(eq(creditNoteLines.creditNoteSourceId, sourceId))
        .all();
      return { ...cn, lines };
    }
    case "journalEntryAccounts": {
      const acct = db
        .select()
        .from(journalEntryAccounts)
        .where(eq(journalEntryAccounts.sourceId, sourceId))
        .get();
      if (!acct) return undefined;
      const subAccounts = db
        .select()
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.parentAccountSourceId, sourceId))
        .orderBy(asc(journalEntrySubAccounts.subAccountNumber))
        .all();
      return { ...acct, subAccounts };
    }
    case "journalEntrySubAccounts":
      return db
        .select()
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.sourceId, sourceId))
        .get();
    case "journalEntryDetails":
      return db
        .select()
        .from(journalEntryDetails)
        .where(eq(journalEntryDetails.sourceId, sourceId))
        .get();
    case "manualJournalEntries":
      return db
        .select()
        .from(manualJournalEntries)
        .where(eq(manualJournalEntries.sourceId, sourceId))
        .get();
    case "invoiceProfiles":
    case "recurringProfiles":
      return db
        .select()
        .from(recurringProfiles)
        .where(eq(recurringProfiles.sourceId, sourceId))
        .get();
    case "retainers": {
      const r = db.select().from(retainers).where(eq(retainers.sourceId, sourceId)).get();
      if (!r) return r;
      // Every period, newest first, with the time drawn down in each (no rollover between them).
      const periods =
        retainerPeriodsWithUsage(db, businessToday(loadReportBusinessInfo(db)), [sourceId]).get(
          sourceId,
        ) ?? [];
      return { ...r, periods, currentPeriod: currentRetainerPeriod(periods) };
    }
    case "bankConnections": {
      const row = db
        .select()
        .from(bankConnections)
        .where(eq(bankConnections.sourceId, sourceId))
        .get();
      return row ? withSafeRaw(row) : undefined;
    }
    case "bankTransactions":
      return db
        .select()
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, sourceId))
        .get();
    // Never fall back to some other record when the ID is not found: callers use
    // getResource as an existence check before writing.
    case "users": {
      const row = db.select().from(users).where(eq(users.sourceId, sourceId)).get();
      return row ? withSafeRaw(row) : undefined;
    }
    case "businessMemberships":
    case "memberships": {
      const id = Number(sourceId);
      return Number.isInteger(id) && id > 0
        ? db.select().from(memberships).where(eq(memberships.id, id)).get()
        : undefined;
    }
    case "businesses":
      return db.select().from(businesses).where(eq(businesses.sourceId, sourceId)).get();
    case "businessSettings":
      return db
        .select()
        .from(businessSettings)
        .where(eq(businessSettings.businessSourceId, sourceId))
        .get();
    case "accounts":
      return db.select().from(accounts).where(eq(accounts.sourceId, sourceId)).get();
    default:
      return db
        .select()
        .from(businessResources)
        .where(
          and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
        )
        .get();
  }
}

export function getRawSourceRecord(db: DatabaseClient, endpointId: string, sourceId: string) {
  const live = isTypedResource(endpointId) ? getResource(db, endpointId, sourceId) : undefined;
  if (live && isRecord(live) && "rawJson" in live && live.rawJson) {
    return {
      endpointId,
      sourceId,
      rawJson: live.rawJson,
    };
  }
  return db
    .select()
    .from(sourceRecords)
    .where(and(eq(sourceRecords.endpointId, endpointId), eq(sourceRecords.sourceId, sourceId)))
    .get();
}

// ----------------------------------------------------------------------------
// Dashboard Summary (multi-currency aggregate used by GET /api/dashboard)
// ----------------------------------------------------------------------------

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** Whole days between two YYYY-MM-DD calendar dates (b - a). */
function calendarDaysBetween(a: string, b: string): number {
  const toUtc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

export type DashboardOptions = {
  /**
   * Calendar year for the period widgets: monthly P&L (this year and the one before), spending by
   * category and unbilled time. Default: the current year for P&L, all time for the others.
   */
  year?: number;
  /** Client Access: only records of clients this allows are counted (records with no client pass). */
  allowClient?: ((clientSourceId: string | null) => boolean) | null;
};

/**
 * Every dashboard widget in one call, in one currency: counts and totals, outstanding/overdue with
 * aging, monthly P&L, spending by category, unbilled time and bank connections.
 */
export function summarizeDashboard(
  db: DatabaseClient,
  requestedCurrency?: string,
  options: DashboardOptions = {},
) {
  const biz = loadReportBusinessInfo(db);
  const baseCurrency = biz.baseCurrency;
  const currency = (requestedCurrency?.trim() || baseCurrency).toUpperCase();
  const today = businessToday(biz);
  const selectedYear = options.year && Number.isInteger(options.year) ? options.year : undefined;
  // Years are fiscal years (identified by the year they start in), so the widgets follow Settings → fiscal year end.
  const fyStartMonth = biz.fiscalYearStartMonth;
  const thisYear = selectedYear ?? fiscalYearOf(today, fyStartMonth);
  const selectedRange = selectedYear ? fiscalYearRange(selectedYear, fyStartMonth) : null;
  const inSelectedYear = (date: string | null | undefined) => {
    if (!selectedRange) return true;
    const d = (date ?? "").slice(0, 10);
    return d >= selectedRange.start && d <= selectedRange.end;
  };

  const activeClients = db
    .select()
    .from(clients)
    .where(sql`coalesce(${clients.visibilityState}, 0) not in (1, 2)`)
    .all()
    .filter((c) => !options.allowClient || options.allowClient(c.sourceId));

  const activeInvoices = db
    .select()
    .from(invoices)
    .where(sql`coalesce(${invoices.visibilityState}, 0) not in (1, 2)`)
    .all()
    .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null));

  const activeEstimates = db
    .select()
    .from(estimates)
    .where(sql`coalesce(${estimates.visibilityState}, 0) not in (1, 2)`)
    .all()
    .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null));

  const activePayments = db
    .select()
    .from(payments)
    .where(sql`coalesce(${payments.visibilityState}, 0) not in (1, 2)`)
    .all()
    .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null));

  const activeExpenses = db
    .select()
    .from(expenses)
    .where(sql`coalesce(${expenses.visibilityState}, 0) not in (1, 2)`)
    .all()
    .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null));

  const byCurrency: Record<
    string,
    {
      overdue: number;
      outstanding: number;
      draft: number;
      paid: number;
      invoicedTotal: number;
      expensesTotal: number;
      paymentsTotal: number;
    }
  > = {};

  const curOf = (c: string | null | undefined) => (c || baseCurrency).toUpperCase();
  const availableCurrencies = Array.from(
    new Set([
      baseCurrency,
      currency,
      ...activeInvoices.map((i) => curOf(i.currencyCode)),
      ...activeExpenses.map((e) => curOf(e.currencyCode)),
      ...activePayments.map((p) => curOf(p.currencyCode)),
    ]),
  ).sort();

  for (const curr of availableCurrencies) {
    const currInvs = activeInvoices.filter((i) => curOf(i.currencyCode) === curr);
    const currExps = activeExpenses.filter((e) => curOf(e.currencyCode) === curr);
    const currPays = activePayments.filter((p) => curOf(p.currencyCode) === curr);

    let overdue = 0;
    let outstanding = 0;
    let draft = 0;
    let paid = 0;
    let invoicedTotal = 0;

    for (const inv of currInvs) {
      const amt = num(inv.amount);
      const out = num(inv.outstanding);
      const paidAmt = num(inv.paidAmount ?? Math.max(0, amt - out));
      const isDraft =
        inv.status === "draft" || inv.v3Status === "draft" || inv.displayStatus === "draft";
      if (isDraft) {
        draft = addMoney(draft, out || amt);
      } else {
        invoicedTotal = addMoney(invoicedTotal, amt);
        paid = addMoney(paid, paidAmt);
        if (out > 0) {
          outstanding = addMoney(outstanding, out);
          const isOverdue = Boolean(inv.dueDate && inv.dueDate.slice(0, 10) < today);
          if (isOverdue) overdue = addMoney(overdue, out);
        }
      }
    }

    byCurrency[curr] = {
      overdue: round2(overdue),
      outstanding: round2(outstanding),
      draft: round2(draft),
      paid: round2(paid),
      invoicedTotal: round2(invoicedTotal),
      expensesTotal: sumMoney(currExps.map((e) => num(e.amount))),
      paymentsTotal: sumMoney(currPays.map((p) => num(p.amount))),
    };
  }

  const currInvoices = activeInvoices.filter((i) => curOf(i.currencyCode) === currency);
  const currEstimates = activeEstimates.filter((e) => curOf(e.currencyCode) === currency);
  const currPayments = activePayments.filter((p) => curOf(p.currencyCode) === currency);
  const currExpenses = activeExpenses.filter((e) => curOf(e.currencyCode) === currency);
  const emptyTotals = {
    overdue: 0,
    outstanding: 0,
    draft: 0,
    paid: 0,
    invoicedTotal: 0,
    expensesTotal: 0,
    paymentsTotal: 0,
  };
  byCurrency[currency] ??= emptyTotals;

  // Aging buckets (days past due, against today in the business timezone) in the selected currency
  const bucketTotals = { "0-30": 0, "31-60": 0, "61-90": 0, "91+": 0 };
  for (const inv of currInvoices) {
    const isDraft =
      inv.status === "draft" || inv.v3Status === "draft" || inv.displayStatus === "draft";
    const out = num(inv.outstanding);
    if (isDraft || out <= 0) continue;
    const refDateStr = (inv.dueDate || inv.createDate || today).slice(0, 10);
    const days = calendarDaysBetween(refDateStr, today);
    if (days <= 0) continue; // not yet due
    if (days <= 30) bucketTotals["0-30"] = addMoney(bucketTotals["0-30"], out);
    else if (days <= 60) bucketTotals["31-60"] = addMoney(bucketTotals["31-60"], out);
    else if (days <= 90) bucketTotals["61-90"] = addMoney(bucketTotals["61-90"], out);
    else bucketTotals["91+"] = addMoney(bucketTotals["91+"], out);
  }

  const outstandingInvoices = {
    totalOutstanding: byCurrency[currency].outstanding,
    totalOverdue: byCurrency[currency].overdue,
    totalDraft: byCurrency[currency].draft,
    agingBuckets: [
      { label: "1-30 Days", key: "0-30", amount: round2(bucketTotals["0-30"]) },
      { label: "31-60 Days", key: "31-60", amount: round2(bucketTotals["31-60"]) },
      { label: "61-90 Days", key: "61-90", amount: round2(bucketTotals["61-90"]) },
      { label: "91+ Days", key: "91+", amount: round2(bucketTotals["91+"]) },
    ],
  };

  // Monthly Profit & Loss for the current and previous calendar year. Income is net of
  // sales tax and expenses exclude recoverable tax, exactly like the Profit and Loss report.
  const lineTaxMinor = new Map<string, number>();
  for (const l of db
    .select({
      invoiceSourceId: invoiceLines.invoiceSourceId,
      t1: invoiceLines.taxAmount1,
      t2: invoiceLines.taxAmount2,
    })
    .from(invoiceLines)
    .all()) {
    lineTaxMinor.set(
      l.invoiceSourceId,
      (lineTaxMinor.get(l.invoiceSourceId) ?? 0) + toMinor(num(l.t1)) + toMinor(num(l.t2)),
    );
  }
  const incomeInvoice = (i: (typeof currInvoices)[number]) => {
    const amount = num(i.amount);
    return { amount, netAmount: fromMinor(toMinor(amount) - (lineTaxMinor.get(i.sourceId) ?? 0)) };
  };
  // Cash collected: each payment's income share, allocated in whole cents over its invoice's
  // payments in date order up to the invoice's total, as the cash Profit and Loss does (#172).
  // An overpayment is client credit, not income; a payment from it counts when it pays an
  // invoice, and a payment from a credit note isn't cash.
  const overpaymentCreditIds = new Set(
    db
      .select({ sourceId: creditNotes.sourceId, creditType: creditNotes.creditType })
      .from(creditNotes)
      .all()
      .filter((cn) => isOverpaymentCreditType(cn.creditType))
      .map((cn) => cn.sourceId),
  );
  const paidInCash = (p: (typeof activePayments)[number]) =>
    !(p.fromCredit || p.creditNoteSourceId) ||
    (Boolean(p.creditNoteSourceId) && overpaymentCreditIds.has(p.creditNoteSourceId!));
  const invoiceCash = allocateInvoiceCash(
    new Map(activeInvoices.map((i) => [i.sourceId, incomeInvoice(i)])),
    activePayments.map((p) => ({
      id: p.sourceId,
      invoiceSourceId: p.invoiceSourceId,
      date: (p.date ?? "").slice(0, 10),
      amount: num(p.amount),
    })),
  );
  const expenseTaxMinor = loadRecoverableExpenseTaxMinor(db, biz.expenseTaxRecoverable);
  const costOf = (e: (typeof currExpenses)[number]) =>
    expenseCost(num(e.amount), expenseTaxMinor.get(e.sourceId) ?? 0);
  const sumMinor = (values: number[]) => fromMinor(values.reduce((acc, v) => acc + toMinor(v), 0));
  const buildYearlyPnl = (year: number) =>
    MONTH_NAMES.map((_, idx) => {
      const monthIdx = (fyStartMonth - 1 + idx) % 12;
      const ym = `${fyStartMonth - 1 + idx >= 12 ? year + 1 : year}-${String(monthIdx + 1).padStart(2, "0")}`;
      const label = MONTH_NAMES[monthIdx];
      const incomeBilled = sumMinor(
        currInvoices
          .filter(
            (i) =>
              i.status !== "draft" && i.v3Status !== "draft" && (i.createDate ?? "").startsWith(ym),
          )
          .map((i) => invoiceIncome(incomeInvoice(i))),
      );
      const cashCollected = sumMinor(
        currPayments
          .filter((p) => paidInCash(p) && (p.date ?? "").startsWith(ym))
          .map((p) => receiptIncome(invoiceCash.byEntry, p.sourceId, num(p.amount))),
      );
      const expTotal = sumMinor(
        currExpenses.filter((e) => (e.date ?? "").startsWith(ym)).map(costOf),
      );
      return {
        month: ym,
        label,
        incomeBilled,
        cashCollected,
        expenses: expTotal,
        netProfit: addMoney(incomeBilled, -expTotal),
        cashNetProfit: addMoney(cashCollected, -expTotal),
      };
    });

  const pnlThisYear = buildYearlyPnl(thisYear);
  const pnlLastYear = buildYearlyPnl(thisYear - 1);

  // Top Spending Categories in selected currency
  const categories = db.select().from(expenseCategories).all();
  const catMap = new Map(categories.map((c) => [c.sourceId, c.category ?? "Uncategorized"]));
  const catSums = new Map<string, { categoryId: string; categoryName: string; amount: number }>();

  const periodExpenses = currExpenses.filter((e) => inSelectedYear(e.date));
  for (const exp of periodExpenses) {
    const catId = exp.categorySourceId || "uncategorized";
    const catName = catMap.get(catId) ?? "Uncategorized";
    const entry = catSums.get(catId) ?? { categoryId: catId, categoryName: catName, amount: 0 };
    entry.amount = addMoney(entry.amount, num(exp.amount));
    catSums.set(catId, entry);
  }

  const totalSpending = sumMoney(periodExpenses.map((e) => num(e.amount)));
  const spendingByCategory = Array.from(catSums.values())
    .sort((a, b) => b.amount - a.amount)
    .map((item) => ({
      categoryId: item.categoryId,
      categoryName: item.categoryName,
      amount: round2(item.amount),
      percentage: totalSpending > 0 ? round2((item.amount / totalSpending) * 100) : 0,
    }));

  // Unbilled Time: the same figure (and rate rule) as the dashboard card and the reports.
  const unbilledTime = summarizeUnbilledTime(db, { year: selectedYear });

  const bankConnectionsRows = db.select().from(bankConnections).all().map(withSafeRaw);

  return {
    currency,
    /** The year of `profitAndLoss.months`; also filters spending and unbilled time when requested. */
    year: thisYear,
    availableCurrencies,
    clients: { count: activeClients.length },
    invoices: {
      count: currInvoices.length,
      total: sumMoney(currInvoices.map((i) => num(i.amount))),
    },
    estimates: {
      count: currEstimates.length,
      total: sumMoney(currEstimates.map((e) => num(e.amount))),
    },
    payments: {
      count: currPayments.length,
      total: sumMoney(currPayments.map((p) => num(p.amount))),
    },
    expenses: {
      count: currExpenses.length,
      total: sumMoney(currExpenses.map((e) => num(e.amount))),
    },
    byCurrency,
    outstandingInvoices,
    profitAndLoss: {
      [String(thisYear)]: pnlThisYear,
      [String(thisYear - 1)]: pnlLastYear,
      months: pnlThisYear,
    },
    spendingByCategory,
    unbilledTime,
    bankConnections: bankConnectionsRows,
    resources: db
      .select({
        endpointId: sourceRecords.endpointId,
        count: sql<number>`count(*)`,
      })
      .from(sourceRecords)
      .groupBy(sourceRecords.endpointId)
      .all(),
  };
}

// ----------------------------------------------------------------------------
// Next Sequential ID & Document Number Generators
// ----------------------------------------------------------------------------

/** 20 random base-36 characters (about 100 bits). */
function randomSlugSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/** Next sequential numeric source ID for a table (max + 1, starting at 1). */
function nextNumericSourceId(db: DatabaseClient, table: { sourceId: unknown }): string {
  const row = db
    .select({ max: sql<number>`max(cast(${table.sourceId as never} as integer))` })
    .from(table as never)
    .get() as { max: number | null } | undefined;
  const currentMax = Number(row?.max ?? 0);
  return String((Number.isFinite(currentMax) ? Math.max(currentMax, 0) : 0) + 1);
}

/** Default document theme colour from business settings (empty when not configured). */
/** The business's date format setting, when one is set; nothing otherwise (documents then use the locale). */
function businessDateFormat(db: DatabaseClient): { date_format?: string } {
  const business = readSettings(db).business as Record<string, unknown> | undefined;
  const format = typeof business?.dateFormat === "string" ? business.dateFormat.trim() : "";
  return format ? { date_format: format } : {};
}

const DOCUMENT_FONTS = ["sans", "serif", "classic", "mono"];
const DOCUMENT_TEMPLATES = ["modern", "classic", "simple"];

/**
 * A document's style as chosen in the editor ("Customize Invoice Style"): only the keys the body sets,
 * validated. Kept in rawJson (where the editor and views read it) and mirrored into presentation.
 */
export function documentStyleFields(body: Record<string, unknown>): {
  accentColor?: string;
  fontFamily?: string;
  templateStyle?: string;
  styleOverride?: boolean;
} {
  const out: {
    accentColor?: string;
    fontFamily?: string;
    templateStyle?: string;
    styleOverride?: boolean;
  } = {};
  // Set by the editor when the style was chosen for this document: it then wins over Settings → Brand.
  if (body.styleOverride === true) out.styleOverride = true;
  const accent = str(body.accentColor ?? body.accent_color);
  if (accent && /^#[0-9a-f]{6}$/i.test(accent)) out.accentColor = accent;
  const font = str(body.fontFamily ?? body.font_family);
  if (font && DOCUMENT_FONTS.includes(font)) out.fontFamily = font;
  const template = str(body.templateStyle ?? body.template_style);
  if (template && DOCUMENT_TEMPLATES.includes(template)) out.templateStyle = template;
  return out;
}

function presentationWithStyle(
  presentation: Record<string, unknown>,
  style: ReturnType<typeof documentStyleFields>,
): Record<string, unknown> {
  return {
    ...presentation,
    ...(style.accentColor ? { theme_primary_color: style.accentColor } : {}),
    ...(style.fontFamily ? { theme_font_name: style.fontFamily } : {}),
    ...(style.templateStyle ? { theme_layout: style.templateStyle } : {}),
  };
}

function defaultThemeColor(db: DatabaseClient): string {
  return (
    db.select({ c: businessSettings.themePrimaryColor }).from(businessSettings).limit(1).get()?.c ??
    ""
  );
}

export function nextInvoiceNumber(db: DatabaseClient): string {
  const row = db
    .select({ max: sql<number>`max(cast(${invoices.invoiceNumber} as integer))` })
    .from(invoices)
    .get();
  return String((row?.max ?? 0) + 1).padStart(7, "0");
}

export function nextEstimateNumber(db: DatabaseClient): string {
  const row = db
    .select({ max: sql<number>`max(cast(${estimates.estimateNumber} as integer))` })
    .from(estimates)
    .get();
  return String((row?.max ?? 0) + 1).padStart(7, "0");
}

function nextCreditNumber(db: DatabaseClient): string {
  const row = db
    .select({ max: sql<number>`max(cast(${creditNotes.creditNumber} as integer))` })
    .from(creditNotes)
    .get();
  return String((row?.max ?? 0) + 1).padStart(7, "0");
}

// ----------------------------------------------------------------------------
// Line Item Normalization & Math (Invoices & Estimates)
// ----------------------------------------------------------------------------

type NormalizedLineItem = {
  position: number;
  lineType: string;
  name: string | null;
  description: string | null;
  qty: number;
  unitCost: number;
  lineSubtotal: number;
  taxName1: string | null;
  taxRate1: number;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2: number;
  taxAmount2: number;
  compoundedTax: boolean;
  modernTimeEntries: string[];
  /** The project a line bills (lines from generate_invoice), for the project's billed amount. */
  projectSourceId: string | null;
  expenseSourceId: string | null;
  itemSourceId: string | null;
  taskSourceId: string | null;
  /** A late fee line (see isLateFeeLine): not discounted, and left out of a percentage deposit. */
  lateFee: boolean;
};

/**
 * A line sent without the late fee mark (an older client, or the API) keeps it when it is still the
 * late fee line it was: same position, same name. So a translated "Frais de retard" stays a late fee.
 */
function keepLateFeeMarks(next: unknown[], previous: unknown): unknown[] {
  const old = Array.isArray(previous) ? (previous as unknown[]) : [];
  return next.map((l, i) => {
    if (!isRecord(l) || isLateFeeLine(l)) return l;
    const was = old[i];
    return isRecord(was) && isLateFeeLine(was) && (was.name ?? null) === (l.name ?? null)
      ? { ...l, lateFee: true }
      : l;
  });
}

/** Body keys that set a document's percentage discount. */
const DISCOUNT_KEYS = [
  "discountValue",
  "discount_value",
  "discountPercent",
  "discount_percent",
] as const;

/**
 * The configured taxes marked Compound (by name), for working out which line taxes compound. See
 * lineCompounding in src/shared/document-math.ts.
 */
function compoundTaxes(db: DatabaseClient): (taxName: string) => boolean {
  return compoundTaxLookup(
    db.select({ name: taxes.name, compound: taxes.compound }).from(taxes).all(),
  );
}

/**
 * A line's taxes in the order they are charged, and whether the second compounds. A line that says
 * (`compoundedTax`, as stored lines and FreshBooks-shaped API lines do) keeps what it says;
 * otherwise the taxes' own Compound setting decides, as in the editor.
 */
function lineTaxSlots(
  l: Record<string, unknown>,
  isCompound: ((taxName: string) => boolean) | undefined,
): {
  taxName1: string | null;
  taxRate1: number;
  taxName2: string | null;
  taxRate2: number;
  compoundedTax: boolean;
} {
  const taxName1 = str(l.taxName1 ?? l.tax_name_1);
  // The editor sends the explicit percent (taxPercent1); FreshBooks-shaped lines carry it in taxAmount1.
  const taxRate1 = num(l.taxPercent1 ?? l.taxRate1 ?? l.tax_rate_1 ?? l.taxAmount1 ?? 0);
  const taxName2 = str(l.taxName2 ?? l.tax_name_2);
  const taxRate2 = num(l.taxPercent2 ?? l.taxRate2 ?? l.tax_rate_2 ?? l.taxAmount2 ?? 0);
  const said = l.compoundedTax ?? l.compounded_tax;
  if ((said !== undefined && said !== null) || !isCompound)
    return { taxName1, taxRate1, taxName2, taxRate2, compoundedTax: Boolean(said) };
  const { swap, compounded } = lineCompounding({ taxName1, taxName2 }, isCompound);
  return swap
    ? {
        taxName1: taxName2,
        taxRate1: taxRate2,
        taxName2: taxName1,
        taxRate2: taxRate1,
        compoundedTax: compounded,
      }
    : { taxName1, taxRate1, taxName2, taxRate2, compoundedTax: compounded };
}

function computeDocumentLinesAndTotals(
  body: Body,
  fallbackAmount?: unknown,
  isCompound?: (taxName: string) => boolean,
) {
  const rawLines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
  const discountRate = num(
    body.discountValue ??
      body.discount_value ??
      body.discountPercent ??
      body.discount_percent ??
      (isRecord(body.discount) ? body.discount.rate : 0),
  );

  const parsedLines = rawLines
    .map((l, idx) => {
      const qty = num(l.qty ?? l.quantity ?? 1);
      // Unit cost keeps up to 4 decimals; the line amount is qty × unit cost rounded once to the cent.
      const unitCost = normalizeUnitCost(
        num(l.unitCost ?? l.unit_cost ?? l.unitCostAmount ?? l.rate ?? 0),
      );
      const lineSubtotal = fromMinor(lineAmountMinor(qty, unitCost));
      const { taxName1, taxRate1, taxName2, taxRate2, compoundedTax } = lineTaxSlots(l, isCompound);
      // Stored lines (re-used for a discount-only update) carry the link as modernTimeEntriesJson.
      const teList = l.modernTimeEntries ?? l.modern_time_entries ?? l.modernTimeEntriesJson;
      const modernTimeEntries = Array.isArray(teList)
        ? (teList as unknown[]).map((x) => (isRecord(x) ? String(x.id ?? x.sourceId) : String(x)))
        : [];
      const lineRaw = isRecord(l.rawJson) ? l.rawJson : {};
      return {
        position: idx + 1,
        lineType: String(l.lineType ?? l.type ?? "0"),
        name: str(l.name),
        description: str(l.description),
        qty,
        unitCost,
        lineSubtotal,
        taxName1,
        taxRate1,
        taxName2,
        taxRate2,
        compoundedTax,
        modernTimeEntries,
        projectSourceId: str(l.projectSourceId ?? l.project_id ?? lineRaw.project_id),
        expenseSourceId: str(
          l.expenseSourceId ?? (l.expenseid && Number(l.expenseid) > 0 ? l.expenseid : null),
        ),
        itemSourceId: str(l.itemSourceId ?? l.itemid),
        taskSourceId: str(
          l.taskSourceId ?? (l.taskno && Number(l.taskno) > 0 ? l.taskno : l.taskid),
        ),
        lateFee: isLateFeeLine(l),
      };
    })
    .filter((l) => l.name || l.description || l.lineSubtotal !== 0 || l.unitCost !== 0);

  if (parsedLines.length === 0 && fallbackAmount !== undefined && num(fallbackAmount) > 0) {
    const amt = round2(num(fallbackAmount));
    parsedLines.push({
      position: 1,
      lineType: "0",
      name: str(body.description ?? body.name) ?? "Services",
      description: str(body.notes),
      qty: 1,
      unitCost: amt,
      lineSubtotal: amt,
      taxName1: null,
      taxRate1: 0,
      taxName2: null,
      taxRate2: 0,
      compoundedTax: false,
      modernTimeEntries: [],
      projectSourceId: null,
      expenseSourceId: null,
      itemSourceId: null,
      taskSourceId: null,
      lateFee: false,
    });
  }

  // Money rules (line rounding, discount allocation, per-line tax) live in shared/document-math so the
  // editor's preview and the stored document always agree to the cent.
  const explicitDiscount =
    body.discountTotal !== undefined || body.discount_total !== undefined
      ? Math.abs(num(body.discountTotal ?? body.discount_total))
      : 0;
  const docMath = computeDocumentMath(
    parsedLines.map((l) => ({
      qty: l.qty,
      unitCost: l.unitCost,
      taxRate1: l.taxRate1,
      taxRate2: l.taxRate2,
      compoundedTax: l.compoundedTax,
      // A late fee is charged as set: the invoice discount doesn't apply to it.
      discountable: !l.lateFee,
    })),
    { discountPercent: discountRate, discountAmount: explicitDiscount },
  );
  const subtotal = fromMinor(docMath.subtotalMinor);
  const discountAmount = fromMinor(docMath.discountMinor);
  const lines: NormalizedLineItem[] = parsedLines.map((l, i) => ({
    ...l,
    lineSubtotal: fromMinor(docMath.lineMinor[i]),
    taxAmount1: fromMinor(docMath.tax1Minor[i]),
    taxAmount2: fromMinor(docMath.tax2Minor[i]),
  }));
  const taxTotal = fromMinor(docMath.taxMinor);
  const totalAmount = fromMinor(docMath.totalMinor);
  // What a percentage deposit is worked out on: the total without late fees (a fee never raises it).
  const lateFeeMinor = lines.reduce(
    (sum, l, i) =>
      l.lateFee ? sum + docMath.lineMinor[i] + docMath.tax1Minor[i] + docMath.tax2Minor[i] : sum,
    0,
  );
  const depositBase = fromMinor(docMath.totalMinor - lateFeeMinor);

  return {
    lines,
    depositBase,
    subtotal,
    discountRate,
    discountAmount,
    taxTotal,
    totalAmount,
  };
}

// ----------------------------------------------------------------------------
// Balance & Status Propagation Helpers
// ----------------------------------------------------------------------------

export function recomputeInvoiceBalances(db: DatabaseClient, invoiceSourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return null;

  const activePays = db
    .select()
    .from(payments)
    .where(
      and(eq(payments.invoiceSourceId, invoiceSourceId), sql`${payments.visibilityState} IS NOT 1`),
    )
    .orderBy(desc(payments.date), desc(payments.id))
    .all();

  const totalAmount = round2(num(inv.amount));
  const paidAmount = round2(activePays.reduce((s, p) => s + num(p.amount), 0));
  const outstandingAmount = round2(Math.max(0, totalAmount - paidAmount));
  const currency = inv.currencyCode || baseCurrency;
  const today = businessToday(loadReportBusinessInfo(db));
  const isOverdue = Boolean(inv.dueDate && inv.dueDate < today);

  let paymentStatus: string;
  let v3Status: string;
  let statusStr: string;
  let statusInt: number;
  let displayStatus = inv.displayStatus || "sent";
  let datePaid: string | null = inv.datePaid;

  if (paidAmount > 0 && outstandingAmount <= 0) {
    paymentStatus = "paid";
    v3Status = "paid";
    statusStr = "paid";
    statusInt = 4;
    if (displayStatus === "draft") displayStatus = "sent";
    datePaid = activePays[0]?.date ?? inv.datePaid ?? today;
  } else if (paidAmount > 0 && outstandingAmount > 0) {
    paymentStatus = "partial";
    v3Status = isOverdue ? "overdue" : "partial";
    statusStr = v3Status;
    if (displayStatus === "draft") displayStatus = "sent";
    statusInt = displayStatus === "viewed" ? 3 : 2;
    datePaid = null;
  } else {
    paymentStatus = "unpaid";
    // displayStatus is what an update sets ("Mark as Sent"); v3Status is derived here, so it can't decide.
    const wasDraft = inv.displayStatus
      ? inv.displayStatus === "draft"
      : inv.status === "draft" || inv.v3Status === "draft";
    if (wasDraft) {
      displayStatus = "draft";
      v3Status = "draft";
      statusStr = "draft";
      statusInt = 1;
    } else {
      if (displayStatus !== "viewed") displayStatus = "sent";
      v3Status = isOverdue ? "overdue" : displayStatus;
      statusStr = v3Status;
      statusInt = displayStatus === "viewed" ? 3 : 2;
    }
    datePaid = null;
  }

  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  const updatedTs = fbTimestamp();
  raw.amount = moneyObj(totalAmount, currency);
  raw.paid = moneyObj(paidAmount, currency);
  raw.net_paid_amount = moneyObj(paidAmount, currency);
  raw.outstanding = moneyObj(outstandingAmount, currency);
  raw.payment_status = paymentStatus;
  raw.v3_status = v3Status;
  raw.display_status = displayStatus;
  raw.status = statusInt;
  raw.date_paid = datePaid;
  raw.updated = updatedTs;

  db.update(invoices)
    .set({
      paidAmount: fmt2(paidAmount),
      netPaidAmount: fmt2(paidAmount),
      outstanding: fmt2(outstandingAmount),
      paymentStatus,
      v3Status,
      displayStatus,
      status: statusStr,
      datePaid,
      updatedAt: updatedTs,
      rawJson: raw,
    })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();

  // Payments above the total become (or update) the client's Overpayment credit. Throws 409 when
  // the change would shrink a credit below what was already applied or refunded.
  syncOverpaymentCredit(db, inv, activePays, baseCurrency);

  if (inv.clientSourceId) {
    recomputeClientBalances(db, inv.clientSourceId);
  }

  return getResource(db, "invoices", invoiceSourceId);
}

export function recomputeCreditNoteBalance(db: DatabaseClient, creditNoteSourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const cn = db
    .select()
    .from(creditNotes)
    .where(eq(creditNotes.sourceId, creditNoteSourceId))
    .get();
  if (!cn) return null;

  const creditPays = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.creditNoteSourceId, creditNoteSourceId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all();

  const totalCredit = round2(num(cn.amount));
  const appliedAmount = round2(creditPays.reduce((s, p) => s + num(p.amount), 0));
  const refundedAmount = fromMinor(
    creditRefunds(cn.rawJson).reduce((s, r) => s + toMinor(num(r.amount)), 0),
  );
  // Used = applied to invoices + refunded to the client.
  const usedAmount = round2(appliedAmount + refundedAmount);
  const remainingAmount = round2(Math.max(0, totalCredit - usedAmount));
  const currency = cn.currencyCode || baseCurrency;

  const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
  raw.amount = moneyObj(totalCredit, currency);
  raw.paid = moneyObj(remainingAmount, currency);
  raw.applied_amount = moneyObj(appliedAmount, currency);
  raw.refunded_amount = moneyObj(refundedAmount, currency);

  db.update(creditNotes)
    .set({
      paidAmount: fmt2(usedAmount),
      remainingAmount: fmt2(remainingAmount),
      rawJson: raw,
    })
    .where(eq(creditNotes.sourceId, creditNoteSourceId))
    .run();

  if (cn.clientSourceId) {
    recomputeClientBalances(db, cn.clientSourceId);
  }
  return getResource(db, "creditNotes", creditNoteSourceId);
}

// ----------------------------------------------------------------------------
// Overpayment credits
// ----------------------------------------------------------------------------

/** The Overpayment credit created for an invoice (deleted ones too, so one invoice keeps one credit). */
function linkedOverpaymentCredit(db: DatabaseClient, invoiceSourceId: string) {
  return db
    .select()
    .from(creditNotes)
    .where(
      sql`lower(coalesce(${creditNotes.creditType}, '')) = ${OVERPAYMENT_CREDIT_TYPE} and cast(json_extract(${creditNotes.rawJson}, '$.overpayment_invoice_source_id') as text) = ${invoiceSourceId}`,
    )
    .orderBy(asc(creditNotes.id))
    .get();
}

/** How much of a credit was applied to invoices (per invoice) and refunded, in minor units. */
function creditUsage(db: DatabaseClient, cn: typeof creditNotes.$inferSelect) {
  const pays = db
    .select({ invoiceSourceId: payments.invoiceSourceId, amount: payments.amount })
    .from(payments)
    .where(
      and(eq(payments.creditNoteSourceId, cn.sourceId), sql`${payments.visibilityState} IS NOT 1`),
    )
    .all();
  const appliedByInvoice = new Map<string, number>();
  let appliedMinor = 0;
  for (const p of pays) {
    const m = toMinor(num(p.amount));
    appliedMinor += m;
    const key = p.invoiceSourceId ?? "";
    appliedByInvoice.set(key, (appliedByInvoice.get(key) ?? 0) + m);
  }
  const refundedMinor = creditRefunds(cn.rawJson).reduce((s, r) => s + toMinor(num(r.amount)), 0);
  return { appliedMinor, refundedMinor, usedMinor: appliedMinor + refundedMinor, appliedByInvoice };
}

/** "applied to invoice #0000012 (40.95 USD) and refunded 10.00 USD" */
function describeCreditUse(
  db: DatabaseClient,
  cn: typeof creditNotes.$inferSelect,
  currency: string,
): string {
  const usage = creditUsage(db, cn);
  const parts: string[] = [];
  const applied = Array.from(usage.appliedByInvoice.entries()).map(
    ([id, m]) =>
      `${id ? `invoice #${invoiceLabel(db, id)}` : "a payment"} (${fromMinor(m).toFixed(2)} ${currency})`,
  );
  if (applied.length) parts.push(`applied to ${applied.join(", ")}`);
  if (usage.refundedMinor > 0)
    parts.push(`refunded ${fromMinor(usage.refundedMinor).toFixed(2)} ${currency}`);
  return parts.join(" and ");
}

/**
 * Keeps an invoice's Overpayment credit equal to what its payments exceed its total by (FreshBooks:
 * the extra becomes credit on the client's account). One credit per invoice, in the invoice's
 * currency. Creates it, resizes it, or removes it when nothing is overpaid any more. Refuses (409)
 * a change that would make the overpayment smaller than what the client already used of it.
 *
 * The excess counts every payment on the invoice (credit applications too): it is what the
 * invoice was paid beyond its total, so Accounts Receivable for the invoice never goes negative.
 */
function syncOverpaymentCredit(
  db: DatabaseClient,
  inv: typeof invoices.$inferSelect,
  activePays: Array<typeof payments.$inferSelect>,
  baseCurrency: string,
) {
  const existing = linkedOverpaymentCredit(db, inv.sourceId);
  const existingRaw = existing && isRecord(existing.rawJson) ? existing.rawJson : {};
  // A credit imported from FreshBooks mirrors FreshBooks' own figures: leave it as imported.
  if (existing && existingRaw.overpayment_source === "freshbooks") return;

  const totalMinor = toMinor(num(inv.amount));
  const paidMinor = activePays.reduce((s, p) => s + toMinor(num(p.amount)), 0);
  const excessMinor = (inv.visibilityState ?? 0) === 1 ? 0 : Math.max(0, paidMinor - totalMinor);
  const currency = (inv.currencyCode || baseCurrency).toUpperCase();
  const invLabel = inv.invoiceNumber || inv.sourceId;

  if (!existing && excessMinor === 0) return;

  // Dated when the payments first went past the total.
  let crossDate: string | null = null;
  let running = 0;
  for (const p of [...activePays].sort(
    (a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id - b.id,
  )) {
    running += toMinor(num(p.amount));
    if (running > totalMinor) {
      crossDate = (p.date ?? "").slice(0, 10) || null;
      break;
    }
  }
  const dateVal = crossDate ?? businessToday(loadReportBusinessInfo(db));
  const amountVal = fromMinor(excessMinor).toFixed(2);
  const description = `Overpayment on invoice #${invLabel}`;

  if (!existing) {
    const sourceId = nextNumericSourceId(db, creditNotes);
    const numId = Number(sourceId) || 0;
    const creditNumber = nextCreditNumber(db);
    const clientSourceId = inv.clientSourceId ?? null;
    const rawJson = {
      id: numId,
      creditid: numId,
      credit_number: creditNumber,
      clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
      create_date: dateVal,
      credit_type: OVERPAYMENT_CREDIT_TYPE,
      currency_code: currency,
      amount: moneyObj(amountVal, currency),
      paid: moneyObj(amountVal, currency),
      status: "created",
      display_status: "created",
      description,
      notes: "",
      [OVERPAYMENT_INVOICE_KEY]: inv.sourceId,
      overpayment_invoice_number: invLabel,
      refunds: [],
      vis_state: 0,
    };
    db.insert(creditNotes)
      .values({
        sourceId,
        clientSourceId,
        creditNumber,
        creditType: OVERPAYMENT_CREDIT_TYPE,
        description,
        notes: null,
        terms: null,
        amount: amountVal,
        paidAmount: "0.00",
        remainingAmount: amountVal,
        currencyCode: currency,
        date: dateVal,
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        extArchive: 0,
        linesJson: [{ name: "Overpayment", qty: 1, unitCost: amountVal, amount: amountVal }],
        visibilityState: 0,
        rawJson,
      })
      .run();
    db.insert(creditNoteLines)
      .values({
        creditNoteSourceId: sourceId,
        sourceId: "1",
        name: "Overpayment",
        description,
        quantity: "1",
        unitCostAmount: amountVal,
        amount: amountVal,
        currencyCode: currency,
        rawJson: { name: "Overpayment", qty: 1, amount: amountVal },
      })
      .run();
    if (clientSourceId) recomputeClientBalances(db, clientSourceId);
    return;
  }

  const wasActive = (existing.visibilityState ?? 0) !== 1;
  const currentMinor = wasActive ? toMinor(num(existing.amount)) : 0;
  const usage = creditUsage(db, existing);
  const creditLabel = existing.creditNumber || existing.sourceId;
  if (excessMinor < currentMinor && usage.usedMinor > excessMinor) {
    const leftWith =
      excessMinor > 0 ? `${fromMinor(excessMinor).toFixed(2)} ${currency}` : "nothing";
    throw httpError(
      409,
      `The overpayment on invoice #${invLabel} became credit #${creditLabel}, and ${fromMinor(usage.usedMinor).toFixed(2)} ${currency} of it was already ${describeCreditUse(db, existing, currency)}. This change would leave the overpayment at ${leftWith}. ${[
        usage.appliedMinor > 0 ? "remove the credit payment from that invoice" : "",
        usage.refundedMinor > 0 ? "delete the refund" : "",
      ]
        .filter(Boolean)
        .join(" and ")
        .replace(/^./, (c) => c.toUpperCase())} first.`,
    );
  }

  const prevClient = existing.clientSourceId;
  if (excessMinor === 0) {
    // Nothing overpaid any more and nothing used: the credit goes away.
    const raw = { ...existingRaw, vis_state: 1 };
    db.update(creditNotes)
      .set({ visibilityState: 1, rawJson: raw })
      .where(eq(creditNotes.sourceId, existing.sourceId))
      .run();
    if (prevClient) recomputeClientBalances(db, prevClient);
    return;
  }

  // A credit nobody used yet follows the invoice to its current client.
  const clientSourceId = usage.usedMinor === 0 ? (inv.clientSourceId ?? prevClient) : prevClient;
  const raw = {
    ...existingRaw,
    amount: moneyObj(amountVal, currency),
    currency_code: currency,
    create_date: dateVal,
    description: existing.description || description,
    clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
    overpayment_invoice_number: invLabel,
    vis_state: 0,
  };
  db.update(creditNotes)
    .set({
      amount: amountVal,
      currencyCode: currency,
      date: dateVal,
      clientSourceId,
      visibilityState: 0,
      linesJson: [{ name: "Overpayment", qty: 1, unitCost: amountVal, amount: amountVal }],
      rawJson: raw,
    })
    .where(eq(creditNotes.sourceId, existing.sourceId))
    .run();
  db.update(creditNoteLines)
    .set({ amount: amountVal, unitCostAmount: amountVal, currencyCode: currency })
    .where(eq(creditNoteLines.creditNoteSourceId, existing.sourceId))
    .run();
  recomputeCreditNoteBalance(db, existing.sourceId);
  if (prevClient && prevClient !== clientSourceId) recomputeClientBalances(db, prevClient);
}

export function recomputeClientBalances(db: DatabaseClient, clientSourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) return null;

  const activeInvs = db
    .select()
    .from(invoices)
    .where(eq(invoices.clientSourceId, clientSourceId))
    .all()
    .filter((i) => (i.visibilityState ?? 0) === 0);

  const activeCredits = db
    .select()
    .from(creditNotes)
    .where(eq(creditNotes.clientSourceId, clientSourceId))
    .all()
    .filter((c) => (c.visibilityState ?? 0) === 0);

  const today = businessToday(loadReportBusinessInfo(db));
  const defaultCurr = client.currencyCode || baseCurrency;

  const draftByCurr = new Map<string, number>();
  const outByCurr = new Map<string, number>();
  const overdueByCurr = new Map<string, number>();
  const grandByCurr = new Map<string, number>();
  const creditByCurr = new Map<string, number>();

  for (const inv of activeInvs) {
    const curr = inv.currencyCode || defaultCurr;
    const amt = num(inv.amount);
    const out = num(inv.outstanding);
    const isDraft =
      inv.status === "draft" || inv.v3Status === "draft" || inv.displayStatus === "draft";
    if (isDraft) {
      draftByCurr.set(curr, (draftByCurr.get(curr) ?? 0) + (out || amt));
    } else {
      grandByCurr.set(curr, (grandByCurr.get(curr) ?? 0) + amt);
      if (out > 0) {
        outByCurr.set(curr, (outByCurr.get(curr) ?? 0) + out);
        const isOverdue =
          inv.v3Status === "overdue" ||
          inv.status === "overdue" ||
          Boolean(inv.dueDate && inv.dueDate < today);
        if (isOverdue) {
          overdueByCurr.set(curr, (overdueByCurr.get(curr) ?? 0) + out);
        }
      }
    }
  }

  for (const cn of activeCredits) {
    const curr = cn.currencyCode || defaultCurr;
    const rem = num(cn.remainingAmount ?? cn.amount);
    if (rem > 0) {
      creditByCurr.set(curr, (creditByCurr.get(curr) ?? 0) + rem);
    }
  }

  const toBalanceArray = (map: Map<string, number>, includeZeroDefault = false) => {
    if (map.size === 0 && includeZeroDefault) {
      return [{ amount: moneyObj(0, defaultCurr) }];
    }
    return Array.from(map.entries()).map(([code, val]) => ({
      amount: moneyObj(val, code),
    }));
  };

  const outstandingBalance = toBalanceArray(outByCurr, true);
  const overdueBalance = toBalanceArray(overdueByCurr, false);
  const draftBalance = toBalanceArray(draftByCurr, false);
  const creditBalance = toBalanceArray(creditByCurr, true);
  const grandTotalBalance = toBalanceArray(grandByCurr, true);

  const raw = isRecord(client.rawJson) ? { ...client.rawJson } : {};
  raw.outstanding_balance = outstandingBalance;
  raw.overdue_balance = overdueBalance;
  raw.draft_balance = draftBalance;
  raw.credit_balance = creditBalance;
  raw.grand_total_balance = grandTotalBalance;

  db.update(clients)
    .set({
      outstandingBalanceJson: outstandingBalance,
      overdueBalanceJson: overdueBalance,
      draftBalanceJson: draftBalance,
      creditBalanceJson: creditBalance,
      grandTotalBalanceJson: grandTotalBalance,
      rawJson: raw,
    })
    .where(eq(clients.sourceId, clientSourceId))
    .run();

  return getResource(db, "clients", clientSourceId);
}

export function recomputeProjectTotals(db: DatabaseClient, projectSourceId: string) {
  const proj = db.select().from(projects).where(eq(projects.sourceId, projectSourceId)).get();
  if (!proj) return null;

  const entries = db
    .select()
    .from(timeEntries)
    .where(eq(timeEntries.projectSourceId, projectSourceId))
    .all();

  const loggedDuration = entries
    .filter((e) => e.isLogged !== false)
    .reduce((s, e) => s + Number(e.duration ?? 0), 0);

  // Billed amount: what the project's lines on invoices that aren't deleted add up to. A line counts
  // when it is marked with this project (generate_invoice does that) or lists this project's time
  // (split by seconds when the line also lists other projects' time).
  const seconds = new Map(entries.map((e) => [e.sourceId, Number(e.duration ?? 0)]));
  const invoiceIds = Array.from(
    new Set(entries.map((e) => e.invoiceSourceId).filter((id): id is string => Boolean(id))),
  );
  const lineRows = db
    .select({
      amount: invoiceLines.amount,
      entries: invoiceLines.modernTimeEntriesJson,
      raw: invoiceLines.rawJson,
    })
    .from(invoiceLines)
    .innerJoin(invoices, eq(invoices.sourceId, invoiceLines.invoiceSourceId))
    .where(
      sql`coalesce(${invoices.visibilityState}, 0) <> 1 and (cast(json_extract(${invoiceLines.rawJson}, '$.project_id') as text) = ${projectSourceId}${
        invoiceIds.length > 0
          ? sql` or ${invoiceLines.invoiceSourceId} in (${sql.join(
              invoiceIds.map((id) => sql`${id}`),
              sql`, `,
            )})`
          : sql``
      })`,
    )
    .all();
  let billedMinor = 0;
  for (const l of lineRows) {
    const raw = isRecord(l.raw) ? l.raw : {};
    const amountMinor = toMinor(num(l.amount));
    if (raw.project_id !== undefined && raw.project_id !== null && String(raw.project_id) !== "") {
      if (String(raw.project_id) === projectSourceId) billedMinor += amountMinor;
      continue;
    }
    const ids = Array.isArray(l.entries) ? (l.entries as unknown[]).map(String) : [];
    if (ids.length === 0) continue;
    const mine = ids.filter((id) => seconds.has(id));
    if (mine.length === 0) continue;
    if (mine.length === ids.length) {
      billedMinor += amountMinor;
      continue;
    }
    const all = db
      .select({ id: timeEntries.sourceId, d: timeEntries.duration })
      .from(timeEntries)
      .all();
    const secById = new Map(all.map((r) => [r.id, Number(r.d ?? 0)]));
    const total = ids.reduce((s, id) => s + (secById.get(id) ?? 0), 0);
    const part = mine.reduce((s, id) => s + (secById.get(id) ?? 0), 0);
    billedMinor += total > 0 ? Math.round((amountMinor * part) / total) : 0;
  }
  const billedAmount = fromMinor(billedMinor).toFixed(2);

  const billableEntries = entries.filter((e) => e.billable !== false);
  const billedEntries = billableEntries.filter((e) => e.billed);
  const flat = isFlatRateProject(proj);
  const billedStatus = flat
    ? billedMinor > 0
      ? "billed"
      : "unbilled"
    : billableEntries.length > 0 && billedEntries.length === billableEntries.length
      ? "billed"
      : billedEntries.length > 0
        ? "partially_billed"
        : "unbilled";

  const raw = isRecord(proj.rawJson) ? { ...proj.rawJson } : {};
  raw.logged_duration = loggedDuration;
  raw.billed_status = billedStatus;
  raw.billed_amount = billedAmount;

  db.update(projects)
    .set({
      loggedDuration,
      billedStatus,
      billedAmount,
      rawJson: raw,
    })
    .where(eq(projects.sourceId, projectSourceId))
    .run();

  return getResource(db, "projects", projectSourceId);
}

/** Projects an invoice bills: from lines marked with a project and from the time entries it lists. */
function projectsOnInvoice(db: DatabaseClient, invoiceSourceId: string): Set<string> {
  const out = new Set<string>();
  for (const l of db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, invoiceSourceId))
    .all()) {
    const raw = isRecord(l.rawJson) ? l.rawJson : {};
    if (raw.project_id !== undefined && raw.project_id !== null && String(raw.project_id) !== "")
      out.add(String(raw.project_id));
  }
  for (const te of db
    .select()
    .from(timeEntries)
    .where(eq(timeEntries.invoiceSourceId, invoiceSourceId))
    .all()) {
    if (te.projectSourceId) out.add(te.projectSourceId);
  }
  return out;
}

function invoiceLabel(db: DatabaseClient, invoiceSourceId: string | null | undefined): string {
  if (!invoiceSourceId) return "";
  const inv = db
    .select({ n: invoices.invoiceNumber })
    .from(invoices)
    .where(eq(invoices.sourceId, invoiceSourceId))
    .get();
  return inv?.n || invoiceSourceId;
}

/**
 * Marks time entries billed on an invoice. Refuses (409) an entry that is already billed, on
 * another invoice or marked billed by hand, so time is never invoiced twice.
 */
function linkTimeEntriesToInvoice(
  db: DatabaseClient,
  invoiceSourceId: string,
  ids: string[],
): Set<string> {
  const touched = new Set<string>();
  for (const id of Array.from(new Set(ids))) {
    const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
    if (!te) throw httpError(400, `Time entry ${id} doesn't exist`);
    if (te.invoiceSourceId === invoiceSourceId) continue;
    if (te.billed) {
      const where = te.invoiceSourceId ? ` on invoice ${invoiceLabel(db, te.invoiceSourceId)}` : "";
      throw httpError(
        409,
        `Time entry ${id} is already billed${where}. Remove it from that invoice first.`,
      );
    }
    if (te.activeTimer && !te.isLogged)
      throw httpError(409, `Time entry ${id} is a running timer. Stop it before invoicing it.`);
    const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
    raw.billed = true;
    raw.invoice_id = Number(invoiceSourceId) || invoiceSourceId;
    db.update(timeEntries)
      .set({ billed: true, invoiceSourceId, rawJson: raw })
      .where(eq(timeEntries.sourceId, id))
      .run();
    if (te.projectSourceId) touched.add(te.projectSourceId);
  }
  return touched;
}

/** Makes time entries unbilled again (their invoice or invoice line is gone). */
function releaseTimeEntries(db: DatabaseClient, ids: string[]): Set<string> {
  const touched = new Set<string>();
  for (const id of ids) {
    const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
    if (!te) continue;
    const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
    raw.billed = false;
    raw.invoice_id = null;
    db.update(timeEntries)
      .set({ billed: false, invoiceSourceId: null, rawJson: raw })
      .where(eq(timeEntries.sourceId, id))
      .run();
    if (te.projectSourceId) touched.add(te.projectSourceId);
  }
  return touched;
}

// ----------------------------------------------------------------------------
// Create / Update / Delete Typed Resources (All 30+ Resources)
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// Transactions
// ----------------------------------------------------------------------------

const transactionDepth = new WeakMap<object, number>();

/**
 * Runs `fn` inside one database transaction (better-sqlite3 locally, transactionSync on
 * Durable Object storage). Nested calls join the outer transaction. `fn` must be synchronous.
 */
export function inTransaction<T>(db: DatabaseClient, fn: () => T): T {
  const depth = transactionDepth.get(db) ?? 0;
  if (depth > 0) return fn();
  transactionDepth.set(db, depth + 1);
  try {
    return db.transaction(() => fn());
  } finally {
    transactionDepth.set(db, depth);
  }
}

/**
 * Business-wide default for expense tax entry (Settings → Finance `expenseAmountsIncludeTax`, stored
 * under raw_json.settings.finance). Older installs kept it at the top level of raw_json. Default: true.
 */
function expenseAmountsIncludeTax(db: DatabaseClient): boolean {
  const finance = readSettings(db).finance;
  const fromSettings = isRecord(finance) ? finance.expenseAmountsIncludeTax : undefined;
  if (fromSettings !== undefined) return fromSettings !== false;
  const raw = db
    .select({ rawJson: businessSettings.rawJson })
    .from(businessSettings)
    .limit(1)
    .get()?.rawJson;
  return !(isRecord(raw) && raw.expenseAmountsIncludeTax === false);
}

/**
 * A bill's paid and outstanding amounts and status, from the payments it still has. Run after a
 * payment is added or deleted, or the bill's total changes, so deleting a payment reopens the bill.
 */
function recomputeBillPaid(db: DatabaseClient, billSourceId: string) {
  const bill = db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
  if (!bill) return;
  const paidMinor = db
    .select({ amount: billPayments.amount })
    .from(billPayments)
    .where(
      and(
        eq(billPayments.billSourceId, billSourceId),
        sql`coalesce(${billPayments.visibilityState}, 0) <> 1`,
      ),
    )
    .all()
    .reduce((s, p) => s + toMinor(num(p.amount)), 0);
  const outMinor = Math.max(0, toMinor(num(bill.amount)) - paidMinor);
  const prev = (bill.status ?? "").toLowerCase();
  const status =
    paidMinor <= 0 ? (prev === "draft" ? "draft" : "unpaid") : outMinor <= 0 ? "paid" : "partial";
  const currency = bill.currencyCode ?? "";
  const raw = isRecord(bill.rawJson) ? bill.rawJson : {};
  db.update(bills)
    .set({
      paidAmount: fromMinor(paidMinor).toFixed(2),
      outstandingAmount: fromMinor(outMinor).toFixed(2),
      status,
      rawJson: {
        ...raw,
        paid: moneyObj(fromMinor(paidMinor), currency),
        outstanding: moneyObj(fromMinor(outMinor), currency),
        status,
      },
    })
    .where(eq(bills.sourceId, billSourceId))
    .run();
}

/**
 * Deletes a bill's payments along with the bill. FreshBooks deletes a bill's payments with it (the
 * Delete dialog says so), so the ledger keeps no payment to Accounts Payable for a bill that is gone
 * (#159). Each payment must be deletable itself: not dated in the locked period and not in a
 * completed bank reconciliation, else nothing is deleted.
 */
function deleteBillPayments(db: DatabaseClient, billSourceId: string) {
  const paid = db
    .select({ sourceId: billPayments.sourceId })
    .from(billPayments)
    .where(
      and(
        eq(billPayments.billSourceId, billSourceId),
        sql`coalesce(${billPayments.visibilityState}, 0) <> 1`,
      ),
    )
    .all();
  for (const p of paid) {
    assertTransactionUnlocked(db, "billPayments", p.sourceId);
    assertRecordDeletable(db, "billPayments", p.sourceId);
  }
  for (const p of paid) {
    db.update(billPayments)
      .set({ visibilityState: 1 })
      .where(eq(billPayments.sourceId, p.sourceId))
      .run();
  }
}

/** Largest amount an expense, bill or vendor payment can hold: anything above is a typing mistake. */
const MAX_RECORD_AMOUNT = 1_000_000_000;

/** A money amount from a request, refused when negative, too large (or zero, unless allowed). */
function checkedAmount(value: unknown, label: string, opts: { allowZero?: boolean } = {}): number {
  const n = round2(num(value));
  if (n < 0) throw httpError(400, `${label} can't be negative`);
  if (n >= MAX_RECORD_AMOUNT) throw httpError(400, `${label} is too large`);
  if (n === 0 && !opts.allowZero) throw httpError(400, `${label} must be greater than zero`);
  return n;
}

/** The expense category for an ID, refusing IDs that don't exist (or were deleted). */
function requireExpenseCategory(db: DatabaseClient, categorySourceId: string | null) {
  if (!categorySourceId) return undefined;
  const row = db
    .select()
    .from(expenseCategories)
    .where(eq(expenseCategories.sourceId, categorySourceId))
    .get();
  if (!row || row.visibilityState === 1) throw httpError(400, "Expense category not found");
  return row;
}

type ExpenseTaxSlot = { name: string | null; percent: string | null; amount: number };

/**
 * Tax and total of an expense. `entered` is the amount typed in: the total paid when `taxInclusive`
 * (tax is backed out of it), otherwise the pre-tax subtotal (tax is added on top). An explicit tax
 * amount wins over the percent.
 *
 * A compound tax with a primary tax beside it (lineCompounding) is worked out on the amount plus
 * the primary tax, as on invoices: added on top, it is the rate of (subtotal + primary tax); backed
 * out of a total, it is the outer layer (total × rate / (100 + rate)) and the primary tax is backed
 * out of what is left.
 */
function expenseAmounts(
  entered: number,
  taxInclusive: boolean,
  slots: Array<{ name: string | null; percent: string | null; amount: unknown }>,
  isCompound?: (taxName: string) => boolean,
): { total: number; subtotal: number; taxes: ExpenseTaxSlot[]; compounded: boolean } {
  const { swap, compounded } = isCompound
    ? lineCompounding({ taxName1: slots[0]?.name, taxName2: slots[1]?.name }, isCompound)
    : { swap: false, compounded: false };
  // Work out the primary tax first and the compound tax on top of it (inclusive: the other way).
  const compoundAt = compounded ? (swap ? 0 : 1) : -1;
  const primaryAt = 1 - compoundAt;
  const order = !compounded
    ? slots.map((_, i) => i)
    : taxInclusive
      ? [compoundAt, primaryAt]
      : [primaryAt, compoundAt];
  const taxes: ExpenseTaxSlot[] = slots.map((slot) => ({
    name: slot.name,
    percent: slot.percent,
    amount: 0,
  }));
  for (const i of order) {
    const slot = slots[i];
    let amount: number;
    if (slot.amount !== undefined && slot.amount !== null && slot.amount !== "") {
      amount = checkedAmount(slot.amount, "Tax amount", { allowZero: true });
    } else if (slot.percent) {
      const rate = num(slot.percent);
      // The other tax, when this one is worked out with it: on top of it (a compound tax added
      // on), or out of what is left once the compound tax is backed out (the primary tax).
      const otherMinor = compounded && order[0] !== i ? toMinor(taxes[order[0]].amount) : 0;
      const baseMinor = taxInclusive
        ? toMinor(entered) - (compoundAt !== i ? otherMinor : 0)
        : toMinor(entered) + (compoundAt === i ? otherMinor : 0);
      amount = fromMinor(
        Math.round(taxInclusive ? (baseMinor * rate) / (100 + rate) : (baseMinor * rate) / 100),
      );
    } else {
      amount = 0;
    }
    taxes[i] = { name: slot.name, percent: slot.percent, amount };
  }
  const taxMinor = taxes.reduce((s, t) => s + toMinor(t.amount), 0);
  const total = taxInclusive ? entered : fromMinor(toMinor(entered) + taxMinor);
  const subtotal = fromMinor(toMinor(total) - taxMinor);
  if (subtotal < 0) throw httpError(400, "Tax can't be more than the expense total");
  if (total >= MAX_RECORD_AMOUNT) throw httpError(400, "Amount is too large");
  return { total, subtotal, taxes, compounded };
}

/** Replaces an expense's tax rows (slots 1 and 2) with the given taxes. */
function writeExpenseTaxes(
  db: DatabaseClient,
  expenseSourceId: string,
  currency: string,
  taxes: ExpenseTaxSlot[],
) {
  db.delete(expenseTaxes).where(eq(expenseTaxes.expenseSourceId, expenseSourceId)).run();
  taxes.forEach((t, i) => {
    if (!t.name && !(t.amount > 0)) return;
    db.insert(expenseTaxes)
      .values({
        expenseSourceId,
        slot: i + 1,
        taxName: t.name ?? `Tax ${i + 1}`,
        taxPercent: t.percent ?? "0",
        taxAmount: fmt2(t.amount),
        currencyCode: currency,
      })
      .run();
  });
}

/**
 * Marks a billable expense as billed on an invoice (FreshBooks status 2), so it isn't billed twice.
 * Refuses an expense that is already on another invoice.
 */
function markExpenseInvoiced(db: DatabaseClient, expenseSourceId: string, invoiceSourceId: string) {
  const exp = db.select().from(expenses).where(eq(expenses.sourceId, expenseSourceId)).get();
  if (!exp || exp.visibilityState === 1)
    throw httpError(400, `Expense ${expenseSourceId} not found`);
  if (exp.invoiceSourceId && exp.invoiceSourceId !== invoiceSourceId) {
    const other = db
      .select({ v: invoices.visibilityState })
      .from(invoices)
      .where(eq(invoices.sourceId, exp.invoiceSourceId))
      .get();
    if (other && other.v !== 1)
      throw httpError(409, `The ${exp.vendor ?? "expense"} expense is already on another invoice`);
  }
  const raw = isRecord(exp.rawJson) ? exp.rawJson : {};
  db.update(expenses)
    .set({
      status: 2,
      invoiceSourceId,
      rawJson: { ...raw, status: 2, invoiceid: Number(invoiceSourceId) || invoiceSourceId },
    })
    .where(eq(expenses.sourceId, expenseSourceId))
    .run();
}

/** A deleted invoice's expenses are unbilled again (status 1) and can go on another invoice. */
function releaseInvoicedExpenses(db: DatabaseClient, invoiceSourceId: string) {
  for (const exp of db
    .select()
    .from(expenses)
    .where(eq(expenses.invoiceSourceId, invoiceSourceId))
    .all()) {
    const raw = isRecord(exp.rawJson) ? exp.rawJson : {};
    const status = exp.billable ? 1 : 0;
    db.update(expenses)
      .set({ status, invoiceSourceId: null, rawJson: { ...raw, status, invoiceid: null } })
      .where(eq(expenses.sourceId, exp.sourceId))
      .run();
  }
}

/** Markup percent for a billable expense (0 to 1000). */
function checkedMarkup(value: unknown): string {
  const n = round2(num(value));
  if (n < 0 || n > 1000) throw httpError(400, "Markup must be between 0 and 1000%");
  return String(n);
}

/** A trimmed, non-empty expense category name that no other live category uses (case-insensitive). */
function checkedCategoryName(
  db: DatabaseClient,
  value: unknown,
  selfSourceId: string | null,
): string {
  const name = String(value ?? "").trim();
  if (!name) throw httpError(400, "Enter a category name");
  if (name.length > 100) throw httpError(400, "Category names can be at most 100 characters");
  const clash = db
    .select({ sourceId: expenseCategories.sourceId })
    .from(expenseCategories)
    .where(
      sql`lower(trim(${expenseCategories.category})) = ${name.toLowerCase()} and coalesce(${expenseCategories.visibilityState}, 0) <> 1`,
    )
    .all()
    .find((r) => r.sourceId !== selfSourceId);
  if (clash) throw httpError(409, `A category named "${name}" already exists`);
  return name;
}

/**
 * Vendor fields kept in raw_json (FreshBooks names): contact name, website, account number and
 * default currency. Fields not in `body` keep their previous value.
 */
function vendorDetails(body: Body, prev: Record<string, unknown>) {
  const pick = (keys: string[], prevKey: string) => {
    const key = keys.find((k) => body[k] !== undefined);
    return key
      ? str(String(body[key] ?? "").trim())
      : ((prev[prevKey] as string | null | undefined) ?? null);
  };
  const currency = pick(["currencyCode", "currency_code"], "currency_code");
  if (currency && !/^[A-Za-z]{3}$/.test(currency))
    throw httpError(400, "currencyCode must be a 3-letter currency code");
  return {
    primary_contact_name: pick(["contactName", "primary_contact_name"], "primary_contact_name"),
    website: pick(["website"], "website"),
    account_number: pick(["accountNumber", "account_number"], "account_number"),
    currency_code: currency ? currency.toUpperCase() : null,
  };
}

/** Transactional entry point: every statement of the write commits or rolls back together. */
/**
 * Replace a client's secondary contacts with `contacts` (the client form's list). The primary contact is
 * the client's own name and email and is left alone. Contacts keep their id when it matches a stored one.
 * Does nothing when `contacts` isn't an array, so updates that don't mention contacts keep them.
 */
function syncSecondaryContacts(db: DatabaseClient, clientSourceId: string, contacts: unknown) {
  if (!Array.isArray(contacts)) return;
  const stored = db
    .select()
    .from(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`coalesce(${clientContacts.isPrimary}, 0) = 0`,
      ),
    )
    .all();
  const storedIds = new Set(stored.map((c) => c.sourceId));
  db.delete(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`coalesce(${clientContacts.isPrimary}, 0) = 0`,
      ),
    )
    .run();
  for (const c of contacts) {
    if (!isRecord(c)) continue;
    const firstName = str(c.firstName ?? c.fname);
    const lastName = str(c.lastName ?? c.lname);
    const email = str(c.email);
    if (!firstName && !lastName && !email) continue;
    const given = str(c.sourceId ?? c.id);
    const sourceId = given && storedIds.has(given) ? given : `contact-${crypto.randomUUID()}`;
    storedIds.delete(sourceId);
    db.insert(clientContacts)
      .values({
        clientSourceId,
        sourceId,
        firstName,
        lastName,
        email,
        phone: str(c.phone ?? c.busPhone),
        mobilePhone: str(c.mobilePhone ?? c.mobPhone),
        isPrimary: false,
        rawJson: { userid: sourceId, fname: firstName, lname: lastName, email },
      })
      .run();
  }
}

/**
 * A proposal's sections from a create or update body (FreshBooks: proposals have rich-text
 * sections with images). Content is sanitised (src/shared/rich-text.ts) and an image may only
 * refer to a stored file. Undefined when the body doesn't set sections or the document type.
 */
function proposalFromBody(
  db: DatabaseClient,
  body: Body,
): { isProposal: boolean; sections: ProposalSection[] } | undefined {
  const sectionsInput =
    body.proposalSections ?? body.proposal_sections ?? body.proposalSectionsJson;
  const typeGiven =
    body.documentType !== undefined ||
    body.isProposal !== undefined ||
    body.rich_proposal !== undefined;
  if (sectionsInput === undefined && !typeGiven) return undefined;
  const fileExists = (id: string) =>
    Boolean(db.select({ id: files.id }).from(files).where(eq(files.sourceId, id)).get());
  const sections = normalizeProposalSections(sectionsInput ?? [], { allowFileId: fileExists });
  const isProposal = typeGiven
    ? body.documentType === "proposal" || Boolean(body.isProposal ?? body.rich_proposal)
    : sections.length > 0;
  return { isProposal, sections: isProposal ? sections : [] };
}

export function createTypedResource(
  db: DatabaseClient,
  resource: ResourceName,
  rawBody: Body,
  options: ResourceWriteOptions = {},
) {
  validateResourceBody(unwrapBody(rawBody));
  return inTransaction(db, () => {
    const created = createTypedResourceImpl(db, resource, rawBody, options);
    afterInventoryWrite(
      db,
      resource,
      str((created as Record<string, unknown> | undefined)?.sourceId),
    );
    return created;
  });
}

/**
 * Keeps item stock in step after a write (src/server/repositories/inventory.ts): an invoice takes or
 * gives back stock; an item that starts or stops tracking inventory gets its baseline.
 */
function afterInventoryWrite(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string | null,
  trackingChanged = false,
) {
  if (!sourceId) return;
  if (resource === "invoices") syncInvoiceInventory(db, sourceId);
  else if (resource === "items" && trackingChanged) baselineItemInventory(db, sourceId);
}

function createTypedResourceImpl(
  db: DatabaseClient,
  resource: ResourceName,
  rawBody: Body,
  options: ResourceWriteOptions,
) {
  let body = unwrapBody(rawBody);
  const actor = options.actor ?? null;
  const nowIso = new Date().toISOString();
  const nowFb = fbTimestamp();
  const biz = loadReportBusinessInfo(db);
  const today = businessToday(biz);
  const baseCurrency = biz.baseCurrency;
  const accountingSystemId = biz.accountingSystemId;
  const businessSourceId = biz.businessSourceId;

  switch (resource) {
    case "clients": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, clients);
      const numId = Number(sourceId) || 0;
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      // FreshBooks parity: a new client's language defaults to the business's.
      const language =
        clientLanguage(body.language) ??
        normalizeDocumentLanguage(getBusinessProfile(db).locale) ??
        "en";
      const organization = str(body.organization) ?? "";
      const firstName = str(body.firstName ?? body.fname) ?? "";
      const lastName = str(body.lastName ?? body.lname) ?? "";
      const email = str(body.email) ?? "";
      const busPhone = str(body.busPhone ?? body.bus_phone ?? body.phone) ?? "";
      const mobPhone = str(body.mobPhone ?? body.mob_phone) ?? "";
      const pStreet = str(body.pStreet ?? body.p_street ?? body.street) ?? "";
      const pStreet2 = str(body.pStreet2 ?? body.p_street2 ?? body.street2) ?? "";
      const pCity = str(body.pCity ?? body.p_city ?? body.city) ?? "";
      const pProvince = str(body.pProvince ?? body.p_province ?? body.province) ?? "";
      const pCode = str(body.pCode ?? body.p_code ?? body.postalCode) ?? "";
      const pCountry = str(body.pCountry ?? body.p_country ?? body.country) ?? "";
      if (!organization && !firstName && !lastName && !email) {
        throw httpError(400, "A client needs a name, a company name or an email address.");
      }

      const zeroBal = [{ amount: moneyObj(0, currency) }];
      const rawJson = {
        id: numId,
        userid: numId,
        accounting_systemid: accountingSystemId,
        organization,
        fname: firstName,
        lname: lastName,
        email,
        bus_phone: busPhone,
        mob_phone: mobPhone,
        home_phone: str(body.homePhone ?? body.home_phone),
        fax: str(body.fax) ?? "",
        p_street: pStreet,
        p_street2: pStreet2,
        p_city: pCity,
        p_province: pProvince,
        p_code: pCode,
        p_country: pCountry,
        s_street: str(body.sStreet ?? body.s_street) ?? "",
        s_street2: str(body.sStreet2 ?? body.s_street2) ?? "",
        s_city: str(body.sCity ?? body.s_city) ?? "",
        s_province: str(body.sProvince ?? body.s_province) ?? "",
        s_code: str(body.sCode ?? body.s_code) ?? "",
        s_country: str(body.sCountry ?? body.s_country) ?? "",
        currency_code: currency,
        language,
        vat_name: str(body.vatName ?? body.vat_name),
        vat_number: str(body.vatNumber ?? body.vat_number) ?? "",
        note: str(body.note ?? body.notes),
        allow_late_fees: Boolean(body.allowLateFees ?? body.allow_late_fees ?? false),
        allow_late_notifications: Boolean(
          body.allowLateNotifications ?? body.allow_late_notifications ?? false,
        ),
        role: "client",
        vis_state: 0,
        signup_date: nowFb,
        updated: nowFb,
        outstanding_balance: zeroBal,
        overdue_balance: [],
        credit_balance: zeroBal,
        draft_balance: [],
        grand_total_balance: zeroBal,
      };

      db.insert(clients)
        .values({
          sourceId,
          organization: str(organization),
          firstName: str(firstName),
          lastName: str(lastName),
          email: str(email),
          phone: str(busPhone || mobPhone),
          busPhone: str(busPhone),
          mobPhone: str(mobPhone),
          pStreet: str(pStreet),
          pStreet2: str(pStreet2),
          pCity: str(pCity),
          pProvince: str(pProvince),
          pCode: str(pCode),
          pCountry: str(pCountry),
          vatName: str(body.vatName ?? body.vat_name),
          vatNumber: str(body.vatNumber ?? body.vat_number),
          note: str(body.note ?? body.notes),
          language,
          allowLateFees: Boolean(body.allowLateFees ?? body.allow_late_fees ?? false),
          allowLateNotifications: Boolean(
            body.allowLateNotifications ?? body.allow_late_notifications ?? false,
          ),
          outstandingBalanceJson: zeroBal,
          overdueBalanceJson: [],
          creditBalanceJson: zeroBal,
          draftBalanceJson: [],
          grandTotalBalanceJson: zeroBal,
          // The client's own reminders and late fee, when set; otherwise Settings → Reminders applies.
          lateRemindersJson: remindersFromBody(body) ?? [],
          lateFeeJson: lateFeeFromBody(body) ?? null,
          signupDate: nowFb,
          currencyCode: currency,
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();

      if (firstName || lastName || email || busPhone) {
        db.insert(clientContacts)
          .values({
            clientSourceId: sourceId,
            sourceId: "primary",
            firstName: str(firstName),
            lastName: str(lastName),
            email: str(email),
            phone: str(busPhone),
            mobilePhone: str(mobPhone),
            isPrimary: true,
            rawJson: { contactid: -1, userid: numId, fname: firstName, lname: lastName, email },
          })
          .onConflictDoNothing()
          .run();
      }
      syncSecondaryContacts(db, sourceId, body.contacts);

      return getResource(db, "clients", sourceId);
    }

    case "invoices": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, invoices);
      const numId = Number(sourceId) || 0;
      const clientSourceId = str(body.clientSourceId ?? body.customerid ?? body.clientid);
      const clientRow = clientSourceId
        ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
        : undefined;
      const currency =
        str(body.currencyCode ?? body.currency_code ?? clientRow?.currencyCode) ?? baseCurrency;
      const invoiceNumber = str(body.invoiceNumber ?? body.invoice_number) ?? nextInvoiceNumber(db);
      const createDate = str(body.createDate ?? body.create_date) ?? today;
      const dueDate = str(body.dueDate ?? body.due_date) ?? createDate;

      const math = computeDocumentLinesAndTotals(body, body.amount, compoundTaxes(db));
      const reqStatus = String(
        body.status ?? body.v3Status ?? body.displayStatus ?? "draft",
      ).toLowerCase();
      const isSent =
        reqStatus === "sent" || reqStatus === "2" || reqStatus === "viewed" || reqStatus === "3";
      const isOverdue = isSent && dueDate < today;
      const displayStatus = isSent
        ? reqStatus === "viewed" || reqStatus === "3"
          ? "viewed"
          : "sent"
        : "draft";
      const v3Status = isSent ? (isOverdue ? "overdue" : displayStatus) : "draft";
      const statusInt = displayStatus === "viewed" ? 3 : isSent ? 2 : 1;

      const rawLines = math.lines.map((l) => ({
        lineid: l.position,
        invoiceid: numId,
        taskno: l.position,
        type: Number(l.lineType) || 0,
        name: l.name ?? "",
        description: l.description ?? "",
        qty: String(l.qty),
        unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
        amount: moneyObj(l.lineSubtotal, currency),
        discount: { amount: moneyObj(0, currency), rate: "0", type: "percent" },
        taxName1: l.taxName1,
        taxAmount1: String(l.taxRate1),
        taxNumber1: null,
        taxName2: l.taxName2,
        taxAmount2: String(l.taxRate2),
        taxNumber2: null,
        compounded_tax: l.compoundedTax,
        modern_time_entries: l.modernTimeEntries,
        ...(l.projectSourceId ? { project_id: l.projectSourceId } : {}),
        expenseid: l.expenseSourceId ? Number(l.expenseSourceId) || 0 : 0,
        // The catalog item the line sells (stock moves with it: src/server/repositories/inventory.ts).
        ...(l.itemSourceId ? { itemid: l.itemSourceId } : {}),
        ...(l.lateFee ? { late_fee: true } : {}),
        updated: nowFb,
      }));

      const style = documentStyleFields(body);
      const presentation = presentationWithStyle(
        isRecord(body.presentation ?? body.presentationJson)
          ? ((body.presentation ?? body.presentationJson) as Record<string, unknown>)
          : {
              invoiceid: numId,
              theme_primary_color: defaultThemeColor(db),
              theme_font_name: "modern",
              theme_layout: "simple",
              ...businessDateFormat(db),
            },
        style,
      );

      const description =
        str(body.description) ?? math.lines[0]?.description ?? math.lines[0]?.name ?? "";
      const projectSourceId = str(body.projectSourceId ?? body.project_id ?? body.projectid);

      // A payment schedule takes the place of a deposit (its first installment is the deposit).
      const schedule = paymentScheduleFromBody(body, toMinor(math.depositBase));
      const deposit = schedule ? undefined : depositFromBody(body, math.depositBase);
      // Reminders and late fee: what the request sets, else the client's own, else Settings → Reminders.
      const lateDefaults = lateSettingsForNewInvoice(db, clientSourceId);
      const givenReminders = remindersFromBody(body);
      const givenLateFee = lateFeeFromBody(body);
      const lateReminders =
        givenReminders === undefined ? lateDefaults.lateReminders : givenReminders;
      const lateFee = givenLateFee === undefined ? lateDefaults.lateFee : givenLateFee;
      const rawJson = {
        id: numId,
        ...depositRaw(deposit),
        ...partialPaymentsRaw(body),
        ...onlinePaymentsRaw(body),
        ...(schedule ? { paymentSchedule: schedule } : {}),
        invoiceid: numId,
        projectSourceId,
        project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
        accountid: accountingSystemId,
        accounting_systemid: accountingSystemId,
        invoice_number: invoiceNumber,
        customerid: clientSourceId ? Number(clientSourceId) || 0 : 0,
        ownerid: 1,
        estimateid: body.estimateSourceId ? Number(body.estimateSourceId) || 0 : 0,
        sentid: isSent ? 1 : 0,
        status: statusInt,
        display_status: displayStatus,
        v3_status: v3Status,
        payment_status: "unpaid",
        create_date: createDate,
        created_at: nowFb,
        due_date: dueDate,
        date_paid: null,
        updated: nowFb,
        currency_code: currency,
        language: "en",
        amount: moneyObj(math.totalAmount, currency),
        paid: moneyObj(0, currency),
        net_paid_amount: moneyObj(0, currency),
        outstanding: moneyObj(math.totalAmount, currency),
        discount_value: String(math.discountRate),
        discount_total: moneyObj(math.discountAmount > 0 ? -math.discountAmount : 0, currency),
        po_number: str(body.poNumber ?? body.po_number),
        description,
        notes: str(body.notes) ?? "",
        terms: str(body.terms) ?? "",
        organization: str(body.organization) ?? clientRow?.organization ?? "",
        current_organization: str(body.organization) ?? clientRow?.organization ?? "",
        fname: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? "",
        lname: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? "",
        street: str(body.street) ?? clientRow?.pStreet ?? "",
        street2: str(body.street2) ?? clientRow?.pStreet2 ?? "",
        city: str(body.city) ?? clientRow?.pCity ?? "",
        province: str(body.province) ?? clientRow?.pProvince ?? "",
        code: str(body.code) ?? clientRow?.pCode ?? "",
        country: str(body.country) ?? clientRow?.pCountry ?? "",
        vat_name: str(body.vatName ?? body.vat_name) ?? clientRow?.vatName ?? null,
        vat_number: str(body.vatNumber ?? body.vat_number) ?? clientRow?.vatNumber ?? "",
        ext_archive: 0,
        vis_state: 0,
        lines: rawLines,
        presentation,
        ...style,
        late_reminders: lateReminders,
        late_fee: lateFee,
        contacts: clientRow?.email
          ? [
              {
                contactid: -1,
                email: clientRow.email,
                fname: clientRow.firstName ?? "",
                lname: clientRow.lastName ?? "",
                invoiceid: numId,
                userid: Number(clientRow.sourceId) || 0,
              },
            ]
          : [],
      };

      db.insert(invoices)
        .values({
          sourceId,
          clientSourceId,
          invoiceNumber,
          status: v3Status,
          displayStatus,
          v3Status,
          paymentStatus: "unpaid",
          description: str(description),
          notes: str(body.notes),
          terms: str(body.terms),
          poNumber: str(body.poNumber ?? body.po_number),
          discountValue: String(math.discountRate),
          discountTotal: fmt2(math.discountAmount > 0 ? -math.discountAmount : 0),
          currencyCode: currency,
          amount: fmt2(math.totalAmount),
          ...depositColumns(deposit),
          paidAmount: "0.00",
          netPaidAmount: "0.00",
          outstanding: fmt2(math.totalAmount),
          createDate,
          dueDate,
          datePaid: null,
          estimateSourceId: str(body.estimateSourceId ?? body.estimateid),
          sentId: isSent ? "1" : "0",
          organization: str(body.organization) ?? clientRow?.organization ?? null,
          firstName: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? null,
          lastName: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? null,
          street: str(body.street) ?? clientRow?.pStreet ?? null,
          street2: str(body.street2) ?? clientRow?.pStreet2 ?? null,
          city: str(body.city) ?? clientRow?.pCity ?? null,
          province: str(body.province) ?? clientRow?.pProvince ?? null,
          code: str(body.code) ?? clientRow?.pCode ?? null,
          country: str(body.country) ?? clientRow?.pCountry ?? null,
          vatName: str(body.vatName ?? body.vat_name) ?? clientRow?.vatName ?? null,
          vatNumber: str(body.vatNumber ?? body.vat_number) ?? clientRow?.vatNumber ?? null,
          presentationJson: presentation,
          lateRemindersJson: lateReminders,
          lateFeeJson: lateFee,
          contactsJson: rawJson.contacts,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      for (let i = 0; i < math.lines.length; i++) {
        const l = math.lines[i];
        db.insert(invoiceLines)
          .values({
            invoiceSourceId: sourceId,
            sourceId: String(l.position),
            position: l.position,
            lineType: l.lineType,
            name: l.name,
            description: l.description,
            quantity: String(l.qty),
            unitCostAmount: formatUnitCost(l.unitCost),
            unitCostCurrencyCode: currency,
            amount: fmt2(l.lineSubtotal),
            currencyCode: currency,
            taxName1: l.taxName1,
            taxRate1: String(l.taxRate1),
            taxAmount1: fmt2(l.taxAmount1),
            taxName2: l.taxName2,
            taxRate2: String(l.taxRate2),
            taxAmount2: fmt2(l.taxAmount2),
            compoundedTax: l.compoundedTax,
            modernTimeEntriesJson: l.modernTimeEntries,
            expenseSourceId: l.expenseSourceId,
            itemSourceId: l.itemSourceId,
            taskSourceId: l.taskSourceId,
            updatedAt: nowFb,
            rawJson: rawLines[i],
          })
          .run();

        if (l.expenseSourceId) markExpenseInvoiced(db, l.expenseSourceId, sourceId);
      }

      // Time listed on the lines is billed on this invoice (refused if it's already billed).
      linkTimeEntriesToInvoice(
        db,
        sourceId,
        math.lines.flatMap((l) => l.modernTimeEntries),
      );
      for (const pid of projectsOnInvoice(db, sourceId)) recomputeProjectTotals(db, pid);

      if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }

      return getResource(db, "invoices", sourceId);
    }

    case "estimates": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, estimates);
      const numId = Number(sourceId) || 0;
      const clientSourceId = str(body.clientSourceId ?? body.customerid ?? body.clientid);
      const clientRow = clientSourceId
        ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
        : undefined;
      const currency =
        str(body.currencyCode ?? body.currency_code ?? clientRow?.currencyCode) ?? baseCurrency;
      const estimateNumber =
        str(body.estimateNumber ?? body.estimate_number) ?? nextEstimateNumber(db);
      const createDate = str(body.createDate ?? body.create_date) ?? today;

      const math = computeDocumentLinesAndTotals(body, body.amount, compoundTaxes(db));
      const uiStatus = str(body.uiStatus ?? body.ui_status ?? body.status) ?? "draft";
      const displayStatus = uiStatus === "draft" ? "draft" : "sent";
      const statusInt =
        uiStatus === "invoiced"
          ? 6
          : uiStatus === "accepted"
            ? 5
            : uiStatus === "declined"
              ? 4
              : uiStatus === "viewed"
                ? 3
                : uiStatus === "sent"
                  ? 2
                  : 1;

      const rawLines = math.lines.map((l) => ({
        lineid: l.position,
        estimateid: numId,
        type: Number(l.lineType) || 0,
        name: l.name ?? "",
        description: l.description ?? "",
        qty: String(l.qty),
        unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
        amount: moneyObj(l.lineSubtotal, currency),
        taxName1: l.taxName1,
        taxAmount1: String(l.taxRate1),
        taxName2: l.taxName2,
        taxAmount2: String(l.taxRate2),
        compounded_tax: l.compoundedTax,
        taskid: l.taskSourceId ? Number(l.taskSourceId) || null : null,
      }));

      const style = documentStyleFields(body);
      const presentation = presentationWithStyle(
        isRecord(body.presentation ?? body.presentationJson)
          ? ((body.presentation ?? body.presentationJson) as Record<string, unknown>)
          : {
              estimateid: numId,
              theme_primary_color: defaultThemeColor(db),
              theme_font_name: "modern",
              theme_layout: "simple",
              ...businessDateFormat(db),
            },
        style,
      );

      const description =
        str(body.description) ?? math.lines[0]?.description ?? math.lines[0]?.name ?? "";

      const auditLogs = [
        {
          id: 1,
          logid: 1,
          estimateid: numId,
          event: "Created",
          status: statusInt,
          display_status: displayStatus,
          accepted: uiStatus === "accepted",
          invoiced: uiStatus === "invoiced",
          currency_code: currency,
          amount: moneyObj(math.totalAmount, currency),
          created_at: nowFb,
          ...auditStamp(actor, nowIso),
        },
      ];
      const deposit = depositFromBody(body, math.totalAmount);
      const proposal = proposalFromBody(db, body);

      const rawJson = {
        ...depositRaw(deposit),
        id: numId,
        estimateid: numId,
        estimate_number: estimateNumber,
        accounting_systemid: accountingSystemId,
        customerid: clientSourceId ? Number(clientSourceId) || 0 : 0,
        ownerid: 1,
        sentid: statusInt > 1 ? 1 : 0,
        status: statusInt,
        display_status: displayStatus,
        ui_status: uiStatus,
        accepted: uiStatus === "accepted",
        invoiced: uiStatus === "invoiced",
        rich_proposal: proposal?.isProposal ?? false,
        ...(proposal?.isProposal
          ? { documentType: "proposal", proposalSections: proposal.sections }
          : {}),
        create_date: createDate,
        created_at: nowFb,
        updated: nowFb,
        currency_code: currency,
        language: "en",
        amount: moneyObj(math.totalAmount, currency),
        discount_total: moneyObj(math.discountAmount > 0 ? -math.discountAmount : 0, currency),
        discount_value: String(math.discountRate),
        po_number: str(body.poNumber ?? body.po_number),
        description,
        notes: str(body.notes) ?? "",
        terms: str(body.terms) ?? "",
        organization: str(body.organization) ?? clientRow?.organization ?? "",
        fname: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? "",
        lname: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? "",
        street: str(body.street) ?? clientRow?.pStreet ?? "",
        city: str(body.city) ?? clientRow?.pCity ?? "",
        province: str(body.province) ?? clientRow?.pProvince ?? "",
        code: str(body.code) ?? clientRow?.pCode ?? "",
        country: str(body.country) ?? clientRow?.pCountry ?? "",
        ext_archive: 0,
        vis_state: 0,
        lines: rawLines,
        presentation,
        ...style,
        invoices: [],
        audit_logs: auditLogs,
      };

      db.insert(estimates)
        .values({
          sourceId,
          clientSourceId,
          estimateNumber,
          status: uiStatus,
          uiStatus,
          displayStatus,
          v3Status: uiStatus,
          description: str(description),
          notes: str(body.notes),
          terms: str(body.terms),
          poNumber: str(body.poNumber ?? body.po_number),
          discountValue: String(math.discountRate),
          discountTotal: fmt2(math.discountAmount > 0 ? -math.discountAmount : 0),
          accepted: uiStatus === "accepted",
          invoiced: uiStatus === "invoiced",
          invoiceIdsJson: [],
          isProposal: proposal?.isProposal ?? false,
          proposalSectionsJson: proposal?.isProposal ? proposal.sections : null,
          currencyCode: currency,
          amount: fmt2(math.totalAmount),
          createDate,
          organization: str(body.organization) ?? clientRow?.organization ?? null,
          firstName: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? null,
          lastName: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? null,
          street: str(body.street) ?? clientRow?.pStreet ?? null,
          city: str(body.city) ?? clientRow?.pCity ?? null,
          province: str(body.province) ?? clientRow?.pProvince ?? null,
          code: str(body.code) ?? clientRow?.pCode ?? null,
          country: str(body.country) ?? clientRow?.pCountry ?? null,
          presentationJson: presentation,
          contactsJson: [],
          auditLogsJson: auditLogs,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      for (let i = 0; i < math.lines.length; i++) {
        const l = math.lines[i];
        db.insert(estimateLines)
          .values({
            estimateSourceId: sourceId,
            sourceId: String(l.position),
            position: l.position,
            lineType: l.lineType,
            name: l.name,
            description: l.description,
            quantity: String(l.qty),
            unitCostAmount: formatUnitCost(l.unitCost),
            unitCostCurrencyCode: currency,
            amount: fmt2(l.lineSubtotal),
            currencyCode: currency,
            taxName1: l.taxName1,
            taxRate1: String(l.taxRate1),
            taxAmount1: fmt2(l.taxAmount1),
            taxName2: l.taxName2,
            taxRate2: String(l.taxRate2),
            taxAmount2: fmt2(l.taxAmount2),
            compoundedTax: l.compoundedTax,
            itemSourceId: l.itemSourceId,
            taskSourceId: l.taskSourceId,
            rawJson: rawLines[i],
          })
          .run();
      }

      return getResource(db, "estimates", sourceId);
    }

    case "payments": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, payments);
      const numId = Number(sourceId) || 0;
      const invoiceSourceId = str(body.invoiceSourceId ?? body.invoiceid);
      const invRow = invoiceSourceId
        ? db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get()
        : undefined;
      const clientSourceId = str(body.clientSourceId ?? body.clientid ?? invRow?.clientSourceId);
      const creditNoteSourceId = str(body.creditNoteSourceId ?? body.creditid);
      const fromCredit = Boolean(body.fromCredit ?? body.from_credit ?? creditNoteSourceId);
      const payType = str(body.type) ?? (fromCredit ? "Credit" : "Check");
      const currency =
        str(
          body.currencyCode ??
            body.currency_code ??
            (isRecord(body.amount) ? body.amount.code : null) ??
            invRow?.currencyCode,
        ) ?? baseCurrency;
      const amountVal = round2(num(body.amount));
      const dateVal = str(body.date) ?? today;
      if (!(amountVal > 0)) throw httpError(400, "Payment amount must be greater than 0");
      if (invoiceSourceId && !invRow) throw httpError(404, "Invoice not found");
      if (invRow) assertPaymentCurrency(invRow.currencyCode || baseCurrency, currency);
      const invOutstanding = invRow
        ? round2(num(formatInvoiceRow(invRow, [], undefined, baseCurrency).outstanding))
        : null;
      if (creditNoteSourceId) {
        const cn = db
          .select()
          .from(creditNotes)
          .where(eq(creditNotes.sourceId, creditNoteSourceId))
          .get();
        if (!cn || (cn.visibilityState ?? 0) === 1) throw httpError(404, "Credit note not found");
        const remaining = round2(num(cn.remainingAmount ?? cn.amount));
        if (amountVal > remaining)
          throw httpError(400, `The credit only has ${fmt2(remaining)} remaining`);
        const cnCurrency = (cn.currencyCode || baseCurrency).toUpperCase();
        if (cnCurrency !== currency.toUpperCase())
          throw httpError(400, `The credit is in ${cnCurrency}, not ${currency.toUpperCase()}`);
        if (invOutstanding !== null && amountVal > invOutstanding) {
          throw httpError(400, `The invoice only has ${fmt2(invOutstanding)} outstanding`);
        }
      }
      // Overpayments of an invoice are recorded (a card may settle more than is due) but flagged.
      const overpaidBy =
        invOutstanding !== null && amountVal > invOutstanding
          ? round2(amountVal - invOutstanding)
          : 0;

      const rawJson = {
        id: numId,
        logid: numId,
        ...(overpaidBy > 0 ? { overpaid_amount: fmt2(overpaidBy) } : {}),
        accounting_systemid: accountingSystemId,
        invoiceid: invoiceSourceId ? Number(invoiceSourceId) || invoiceSourceId : null,
        clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
        creditid: creditNoteSourceId ? Number(creditNoteSourceId) || creditNoteSourceId : null,
        amount: moneyObj(amountVal, currency),
        date: dateVal,
        type: payType,
        gateway: str(body.gateway),
        note: str(body.note ?? body.notes) ?? "",
        from_credit: fromCredit,
        send_client_notification: Boolean(
          body.sendClientNotification ?? body.send_client_notification ?? false,
        ),
        updated: nowFb,
        vis_state: 0,
      };

      db.insert(payments)
        .values({
          sourceId,
          invoiceSourceId,
          clientSourceId,
          type: payType,
          gateway: str(body.gateway),
          note: str(body.note ?? body.notes),
          creditNoteSourceId,
          fromCredit,
          sendClientNotification: rawJson.send_client_notification,
          currencyCode: currency,
          amount: fmt2(amountVal),
          date: dateVal,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      if (creditNoteSourceId) {
        recomputeCreditNoteBalance(db, creditNoteSourceId);
      }
      if (invoiceSourceId) {
        recomputeInvoiceBalances(db, invoiceSourceId);
      } else if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }

      return getResource(db, "payments", sourceId);
    }

    case "expenses": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, expenses);
      const numId = Number(sourceId) || 0;
      const categorySourceId = str(body.categorySourceId ?? body.categoryid);
      const catRow = requireExpenseCategory(db, categorySourceId);
      const currency =
        str(
          body.currencyCode ??
            body.currency_code ??
            (isRecord(body.amount) ? body.amount.code : null),
        ) ?? baseCurrency;
      if (body.amount === undefined || body.amount === null || body.amount === "")
        throw httpError(400, "Enter the expense amount");
      const enteredAmount = checkedAmount(body.amount, "Amount");
      const dateVal = str(body.date) ?? today;
      const billable = Boolean(body.billable ?? false);
      const vendor = str(body.vendor);
      const notes = str(body.notes ?? body.description) ?? "";
      const markupPercent = checkedMarkup(body.markupPercent ?? body.markup_percent ?? 0);

      // Tax entry mode: by default the entered amount already includes tax (the total
      // paid) and tax is backed out of it. Send taxInclusive: false (or set the business
      // setting expenseAmountsIncludeTax to false) to enter pre-tax amounts; the stored
      // amount is then the pre-tax amount plus tax.
      const taxPercent1 = str(body.taxPercent1 ?? body.taxRate1);
      const taxPercent2 = str(body.taxPercent2 ?? body.taxRate2);
      const taxInclusive =
        body.taxInclusive !== undefined
          ? body.taxInclusive !== false
          : expenseAmountsIncludeTax(db);
      const taxName1 = str(body.taxName1);
      const taxName2 = str(body.taxName2);
      const amounts = expenseAmounts(
        enteredAmount,
        taxInclusive,
        [
          { name: taxName1, percent: taxPercent1, amount: body.taxAmount1 },
          { name: taxName2, percent: taxPercent2, amount: body.taxAmount2 },
        ],
        compoundTaxes(db),
      );
      const amountVal = amounts.total;
      const taxAmt1 = amounts.taxes[0].amount;
      const taxAmt2 = amounts.taxes[1].amount;

      const rawJson = {
        id: numId,
        expenseid: numId,
        accounting_systemid: accountingSystemId,
        categoryid: Number(categorySourceId) || categorySourceId,
        staffid: actor?.userSourceId ?? null,
        clientid: body.clientSourceId ? Number(body.clientSourceId) || 0 : 0,
        projectid: body.projectSourceId ? Number(body.projectSourceId) || 0 : 0,
        vendor,
        date: dateVal,
        amount: moneyObj(amountVal, currency),
        subtotalAmount: fmt2(amounts.subtotal),
        notes,
        status: billable ? 1 : 0,
        billable,
        is_cogs: Boolean(catRow?.isCogs),
        isduplicate: false,
        from_bulk_import: false,
        has_receipt: false,
        include_receipt: false,
        markup_percent: markupPercent,
        compounded_tax: amounts.compounded,
        taxName1,
        taxPercent1,
        taxAmount1: taxAmt1 > 0 ? moneyObj(taxAmt1, currency) : null,
        taxName2,
        taxPercent2,
        taxAmount2: taxAmt2 > 0 ? moneyObj(taxAmt2, currency) : null,
        updated: nowFb,
        version: `${nowFb}.000000`,
        vis_state: 0,
        category: catRow?.rawJson ?? null,
      };

      db.insert(expenses)
        .values({
          sourceId,
          accountingSystemId,
          categorySourceId,
          clientSourceId: str(body.clientSourceId ?? body.clientid),
          projectSourceId: str(body.projectSourceId ?? body.projectid),
          invoiceSourceId: str(body.invoiceSourceId ?? body.invoiceid),
          // The member who logged it: expenses are scoped to their author for employees.
          staffSourceId: actor?.userSourceId ?? null,
          vendor,
          notes,
          currencyCode: currency,
          amount: fmt2(amountVal),
          date: dateVal,
          bankName: str(body.bankName ?? body.bank_name),
          accountName: str(body.accountName ?? body.account_name),
          status: billable ? 1 : 0,
          markupPercent,
          compoundedTax: amounts.compounded,
          billable,
          // Set only when a receipt is really attached (below, or later through the files API).
          hasReceipt: false,
          isCogs: Boolean(catRow?.isCogs),
          isDuplicate: Boolean(body.isDuplicate ?? body.isduplicate ?? false),
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      writeExpenseTaxes(db, sourceId, currency, amounts.taxes);

      const receiptFileSourceId = str(body.receiptFileSourceId);
      if (receiptFileSourceId) setExpenseReceipt(db, sourceId, receiptFileSourceId);

      return getResource(db, "expenses", sourceId);
    }

    case "expenseCategories": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, expenseCategories);
      const numId = Number(sourceId) || 0;
      const category = checkedCategoryName(db, body.category ?? body.name ?? body.title, null);
      const rawJson = {
        id: numId,
        categoryid: numId,
        category,
        parentid: body.parentSourceId ? Number(body.parentSourceId) : null,
        is_cogs: Boolean(body.isCogs ?? body.is_cogs ?? false),
        is_editable: true,
        transaction_posted: false,
        created_at: nowFb,
        updated_at: nowFb,
        vis_state: 0,
      };
      // Without a mapping, a new category maps to the expense account with exactly its name.
      const requestedAccount = mappedAccountFromBody(db, body, "expense");
      const accountSourceId =
        requestedAccount !== undefined
          ? requestedAccount
          : sameNameAccount(db, category, "expense");
      db.insert(expenseCategories)
        .values({
          sourceId,
          category,
          accountSourceId: accountSourceId ?? null,
          parentSourceId: str(body.parentSourceId ?? body.parentid),
          createdAt: nowFb,
          updatedAt: nowFb,
          isCogs: Boolean(body.isCogs ?? body.is_cogs ?? false),
          isEditable: true,
          transactionPosted: false,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "expenseCategories", sourceId);
    }

    case "items": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, items);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.title);
      if (!name) throw httpError(400, "Item name is required");
      const description = str(body.description) ?? "";
      const qty = str(body.quantity ?? body.qty) ?? "1";
      const unitCostAmt = fmt2(
        body.unitCostAmount ?? body.unit_cost ?? body.unitCost ?? body.amount ?? body.rate ?? 0,
      );
      const currency =
        str(body.unitCostCurrencyCode ?? body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const tax1 = str(body.tax1SourceId ?? body.tax1) ?? "0";
      const tax2 = str(body.tax2SourceId ?? body.tax2) ?? "0";
      const inventory = itemStockFromBody(body) ?? null;
      const rawJson = {
        id: numId,
        itemid: numId,
        accounting_systemid: accountingSystemId,
        name,
        description,
        qty,
        unit_cost: { amount: unitCostAmt, code: currency },
        inventory,
        low_stock_threshold: itemThresholdFromBody(body) ?? "0",
        sku: str(body.sku),
        tax1: Number(tax1) || 0,
        tax2: Number(tax2) || 0,
        updated: nowFb,
        vis_state: 0,
      };
      db.insert(items)
        .values({
          sourceId,
          name,
          description,
          sku: str(body.sku),
          inventory,
          quantity: qty,
          unitCostAmount: unitCostAmt,
          unitCostCurrencyCode: currency,
          tax1SourceId: tax1,
          tax2SourceId: tax2,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "items", sourceId);
    }

    case "taxes": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, taxes);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.title) ?? "Tax";
      const amount = str(body.amount ?? body.rate ?? "0") ?? "0";
      const number = str(body.number ?? body.taxNumber);
      const compound = Boolean(body.compound ?? false);
      const rawJson = {
        id: numId,
        taxid: numId,
        accounting_systemid: accountingSystemId,
        name,
        amount,
        number,
        compound,
        updated: nowFb,
      };
      // Without a mapping, a new tax maps to the liability account with exactly its name.
      const requestedAccount = mappedAccountFromBody(db, body, "liability");
      const accountSourceId =
        requestedAccount !== undefined ? requestedAccount : sameNameAccount(db, name, "liability");
      const recoverable = recoverableFromBody(body);
      db.insert(taxes)
        .values({
          sourceId,
          accountingSystemId,
          name,
          number,
          amount,
          compound,
          accountSourceId: accountSourceId ?? null,
          recoverable: recoverable ?? null,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "taxes", sourceId);
    }

    case "projects": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, projects);
      const numId = Number(sourceId) || 0;
      const title = str(body.title ?? body.name);
      if (!title) throw httpError(400, "Project name is required");
      const internal = Boolean(body.internal ?? false);
      const clientSourceId = internal
        ? null
        : str(body.clientSourceId ?? body.client_id ?? body.clientid);
      const fixedPriceIn =
        body.fixedPriceAmount ?? body.fixed_price ?? body.fixedPrice ?? body.flatRate;
      const fixedPriceAmount = fixedPriceIn !== undefined ? fmt2(fixedPriceIn) : null;
      // Flat rate only when asked for (or when only a fixed price is given); otherwise hourly.
      const projectType =
        normalizeProjectType(str(body.projectType ?? body.project_type)) ??
        (fixedPriceAmount !== null &&
        num(fixedPriceAmount) > 0 &&
        body.rate === undefined &&
        body.rateAmount === undefined
          ? "fixed_price"
          : "hourly_rate");
      const billingMethod = normalizeBillingMethod(str(body.billingMethod ?? body.billing_method));
      const budget = projectBudgetSeconds(body);
      const rateAmount =
        body.rateAmount !== undefined || body.rate !== undefined
          ? fmt2(body.rateAmount ?? body.rate)
          : null;
      const rawJson = {
        id: numId,
        title,
        description: str(body.description) ?? "",
        due_date: str(body.dueDate ?? body.due_date),
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        internal,
        budget,
        fixed_price: fixedPriceAmount,
        rate: rateAmount,
        billing_method: billingMethod,
        project_type: projectType,
        active: true,
        complete: false,
        created_at: nowIso.slice(0, 19),
        updated_at: nowIso.slice(0, 19),
        logged_duration: 0,
        services: [],
        billed_amount: "0.00",
        billed_status: "unbilled",
      };
      db.insert(projects)
        .values({
          sourceId,
          businessSourceId,
          clientSourceId,
          title,
          description: str(body.description),
          projectType,
          billingMethod,
          fixedPriceAmount,
          rateAmount,
          flatRate: fixedPriceAmount,
          budget: budget !== null ? String(budget) : null,
          dueDate: str(body.dueDate ?? body.due_date),
          internal,
          projectManagerId: str(body.projectManagerId ?? body.project_manager_id),
          // Internal projects have no client to invite.
          clientAccess: !internal && Boolean(body.clientAccess ?? false),
          billedAmount: "0.00",
          billedStatus: "unbilled",
          complete: false,
          active: true,
          loggedDuration: 0,
          servicesJson: [],
          // "Apply time to retainer": this project's time draws down the retainer.
          retainerId: projectRetainerId(db, body.retainerId ?? body.retainer_id, clientSourceId),
          createdAt: nowIso.slice(0, 19),
          updatedAt: nowIso.slice(0, 19),
          rawJson,
        })
        .run();
      return getResource(db, "projects", sourceId);
    }

    case "services": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, services);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.title) ?? "Service";
      const billable = Boolean(body.billable ?? true);
      const rateVal = fmt2(body.rate ?? body.amount ?? 0);
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const rawJson = {
        id: numId,
        business_id: businessSourceId,
        name,
        description: str(body.description) ?? "",
        tax1: str(body.tax1 ?? body.taxSourceId ?? body.tax_id),
        billable,
        project_default: false,
        vis_state: 0,
      };
      db.insert(services)
        .values({
          sourceId,
          businessSourceId,
          name,
          billable,
          visibilityState: 0,
          rawJson,
        })
        .run();
      db.insert(serviceRates)
        .values({
          serviceSourceId: sourceId,
          amount: rateVal,
          currencyCode: currency,
          rawJson: {
            service_rate: { rate: rateVal, service_id: numId, business_id: businessSourceId },
          },
        })
        .run();
      return getResource(db, "services", sourceId);
    }

    case "serviceRates": {
      const serviceSourceId = str(body.serviceSourceId ?? body.service_id ?? body.sourceId) ?? "1";
      const rateVal = fmt2(body.rate ?? body.amount ?? 0);
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      db.delete(serviceRates).where(eq(serviceRates.serviceSourceId, serviceSourceId)).run();
      db.insert(serviceRates)
        .values({
          serviceSourceId,
          amount: rateVal,
          currencyCode: currency,
          rawJson: {
            service_rate: {
              rate: rateVal,
              service_id: Number(serviceSourceId) || serviceSourceId,
              business_id: businessSourceId,
            },
          },
        })
        .run();
      return getResource(db, "serviceRates", serviceSourceId);
    }

    case "tasks": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, tasks);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.tname ?? body.title) ?? "Task";
      const description = str(body.description ?? body.tdesc) ?? "";
      const billable = Boolean(body.billable ?? true);
      const rateVal = fmt2(body.rateAmount ?? body.rate ?? body.amount ?? 0);
      const currency = str(body.currencyCode) ?? baseCurrency;
      const rawJson = {
        id: numId,
        taskid: numId,
        name,
        tname: name,
        description,
        tdesc: description,
        billable,
        project_default: false,
        rate: moneyObj(rateVal, currency),
        tax1: 0,
        tax2: 0,
        updated: nowFb,
        vis_state: 0,
      };
      db.insert(tasks)
        .values({
          sourceId,
          name,
          description,
          billable,
          rateAmount: rateVal,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "tasks", sourceId);
    }

    case "timeEntries": {
      // Start and end times (Settings → Time Tracking → Track time as) become a start and a duration.
      body = withStartEndTimes(body, today);
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, timeEntries);
      const numId = Number(sourceId) || 0;
      const clientSourceId = str(body.clientSourceId ?? body.client_id);
      const projectSourceId = str(body.projectSourceId ?? body.project_id);
      const serviceSourceId = str(body.serviceSourceId ?? body.service_id);
      const taskSourceId = str(body.taskSourceId ?? body.task_id);
      const duration = Math.round(num(body.duration ?? (body.hours ? num(body.hours) * 3600 : 0)));
      const isLogged =
        body.isLogged !== undefined
          ? Boolean(body.isLogged)
          : body.is_logged !== undefined
            ? Boolean(body.is_logged)
            : true;
      const activeTimer = Boolean(body.activeTimer ?? body.active_timer ?? !isLogged);
      const startedAt = str(body.startedAt ?? body.started_at ?? body.date) ?? nowIso;
      const billable = Boolean(body.billable ?? true);
      const billed = Boolean(body.billed ?? false);
      const note = str(body.note ?? body.notes ?? body.description) ?? "";

      const identitySourceId =
        str(body.identitySourceId ?? body.identity_id) ?? actor?.userSourceId ?? null;
      const rawJson = {
        id: numId,
        identity_id: identitySourceId,
        is_logged: isLogged,
        started_at: startedAt,
        created_at: nowIso,
        local_started_at: startedAt.replace(/Z$/, ""),
        local_timezone: biz.timezone,
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
        task_id: taskSourceId ? Number(taskSourceId) || taskSourceId : null,
        service_id: serviceSourceId ? Number(serviceSourceId) || serviceSourceId : null,
        note,
        active: true,
        billable,
        billed,
        internal: false,
        duration,
        timer: !isLogged ? { id: numId, is_running: true } : null,
        // "Apply to retainer" (on unless turned off): src/server/repositories/retainer-usage.ts.
        ...(body.applyToRetainer === false ? { apply_to_retainer: false } : {}),
      };

      db.insert(timeEntries)
        .values({
          sourceId,
          businessSourceId,
          identitySourceId,
          clientSourceId,
          projectSourceId,
          serviceSourceId,
          taskSourceId,
          invoiceSourceId: str(body.invoiceSourceId ?? body.invoice_id),
          startedAt,
          localStartedAt: startedAt.replace(/Z$/, ""),
          createdAt: nowIso,
          duration,
          note,
          billable,
          billed,
          isLogged,
          activeTimer,
          rawJson,
        })
        .run();

      // Time for a client with an active retainer draws it down (and is billed by its fee).
      if (!billed) syncTimeEntryRetainer(db, sourceId);
      if (projectSourceId) {
        recomputeProjectTotals(db, projectSourceId);
      }

      return getResource(db, "timeEntries", sourceId);
    }

    case "bills": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, bills);
      // The New Bill form sends the picked vendor's ID as `vendor` (used only when no vendor ID field is sent).
      const vendorIdField = ["vendorSourceId", "vendorid", "vendor_id"].find(
        (k) => body[k] !== undefined,
      );
      const vendorSourceId = str(vendorIdField ? body[vendorIdField] : body.vendor);
      const vendorRow = vendorSourceId
        ? db.select().from(billVendors).where(eq(billVendors.sourceId, vendorSourceId)).get()
        : undefined;
      if (vendorSourceId && (!vendorRow || vendorRow.visibilityState === 1))
        throw httpError(400, "Vendor not found");
      const billNumber =
        str(body.billNumber ?? body.bill_number ?? body.number) ?? `BILL-${sourceId}`;
      const issueDate = str(body.issueDate ?? body.issue_date ?? body.date) ?? today;
      const dueDate = str(body.dueDate ?? body.due_date) ?? issueDate;
      if (dueDate < issueDate) throw httpError(400, "The due date can't be before the issue date");
      const vendorRaw = vendorRow && isRecord(vendorRow.rawJson) ? vendorRow.rawJson : {};
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        str(vendorRaw.currency_code) ??
        baseCurrency;
      // Subtotal and tax are kept apart (#160), as in FreshBooks: the bill posts its cost and its
      // recoverable tax separately, like a paid expense. `amount` is the total with tax.
      const taxIn = body.tax ?? body.taxAmount ?? body.tax_amount;
      const hasTax = taxIn !== undefined && taxIn !== null && taxIn !== "";
      const taxMinor = hasTax ? toMinor(checkedAmount(taxIn, "Tax", { allowZero: true })) : 0;
      const subtotalIn = body.subtotal;
      const hasSubtotal = subtotalIn !== undefined && subtotalIn !== null && subtotalIn !== "";
      const hasAmount = body.amount !== undefined && body.amount !== null && body.amount !== "";
      if (!hasAmount && !hasSubtotal) throw httpError(400, "Enter the bill amount");
      const totalMinor = hasAmount
        ? toMinor(checkedAmount(body.amount, "Amount"))
        : toMinor(checkedAmount(subtotalIn, "Amount")) + taxMinor;
      const subtotalMinor = hasSubtotal
        ? toMinor(checkedAmount(subtotalIn, "Subtotal", { allowZero: true }))
        : totalMinor - taxMinor;
      if (subtotalMinor < 0 || subtotalMinor + taxMinor !== totalMinor)
        throw httpError(400, "The subtotal plus the tax must equal the bill amount");
      const amountVal = fromMinor(totalMinor).toFixed(2);
      let taxLine: Record<string, unknown> = {};
      if (taxMinor > 0) {
        const picked = pickBillTax(
          db.select({ name: taxes.name, amount: taxes.amount }).from(taxes).all(),
          subtotalMinor,
          taxMinor,
          {
            name: str(body.taxName ?? body.tax_name ?? body.taxName1 ?? body.tax_name1),
            percent: str(
              body.taxPercent ?? body.tax_percent ?? body.taxPercent1 ?? body.tax_percent1,
            ),
          },
        );
        if ("choices" in picked)
          throw Object.assign(
            httpError(400, `Choose which tax this is: ${picked.choices.join(", ")}`),
            { details: { code: "bill_tax_required", taxes: picked.choices } },
          );
        taxLine = {
          tax_name1: picked.name,
          tax_percent1: picked.percent,
          tax_amount1: moneyObj(fromMinor(taxMinor), currency),
        };
      }
      // Duplicate protection (#159): the same vendor, bill number, date and amount is most likely a
      // retry or a double entry. Answer 409 with the bill already there unless `force: true` is sent.
      const force = body.force === true || body.force === "true";
      if (!force) {
        const dup = db
          .select({ sourceId: bills.sourceId, amount: bills.amount })
          .from(bills)
          .where(
            and(
              vendorSourceId
                ? eq(bills.vendorSourceId, vendorSourceId)
                : sql`${bills.vendorSourceId} IS NULL`,
              eq(bills.billNumber, billNumber),
              eq(bills.issueDate, issueDate),
              sql`coalesce(${bills.visibilityState}, 0) <> 1`,
            ),
          )
          .all()
          .find((b) => toMinor(num(b.amount)) === totalMinor);
        if (dup)
          throw Object.assign(
            httpError(
              409,
              `Bill ${billNumber} for this vendor, date and amount already exists. Send force: true to add it anyway.`,
            ),
            { details: { code: "duplicate_bill", existingSourceId: dup.sourceId } },
          );
      }
      const category = str(body.category);
      const rawJson = {
        id: Number(sourceId) || sourceId,
        vendorid: vendorSourceId,
        bill_number: billNumber,
        issue_date: issueDate,
        due_date: dueDate,
        amount: moneyObj(amountVal, currency),
        total_amount: moneyObj(amountVal, currency),
        tax_amount: moneyObj(fromMinor(taxMinor), currency),
        paid: moneyObj(0, currency),
        outstanding: moneyObj(amountVal, currency),
        currency_code: currency,
        status: str(body.status) ?? "unpaid",
        notes: str(body.notes),
        category,
        // One line in FreshBooks' shape: the cost before tax and its tax.
        lines: [
          {
            description: str(body.notes) ?? category,
            category,
            amount: moneyObj(fromMinor(subtotalMinor), currency),
            ...taxLine,
          },
        ],
        vis_state: 0,
      };
      db.insert(bills)
        .values({
          sourceId,
          vendorSourceId,
          billNumber,
          issueDate,
          dueDate,
          amount: amountVal,
          paidAmount: "0.00",
          outstandingAmount: amountVal,
          currencyCode: currency,
          status: str(body.status) ?? "unpaid",
          notes: str(body.notes),
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "bills", sourceId);
    }

    case "billPayments": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, billPayments);
      const billSourceId = str(body.billSourceId ?? body.billid ?? body.bill_id);
      const vendorSourceId = str(body.vendorSourceId ?? body.vendorid ?? body.vendor_id);
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const amountVal = fmt2(body.amount ?? 0);
      const dateVal = str(body.date) ?? today;
      const type = str(body.type) ?? "Bank Transfer";
      const rawJson = {
        id: Number(sourceId) || sourceId,
        billid: billSourceId,
        vendorid: vendorSourceId,
        amount: moneyObj(amountVal, currency),
        date: dateVal,
        type,
        note: str(body.note ?? body.notes),
        vis_state: 0,
      };
      db.insert(billPayments)
        .values({
          sourceId,
          billSourceId,
          vendorSourceId,
          amount: amountVal,
          currencyCode: currency,
          date: dateVal,
          type,
          note: str(body.note ?? body.notes),
          visibilityState: 0,
          rawJson,
        })
        .run();

      if (billSourceId) recomputeBillPaid(db, billSourceId);
      return getResource(db, "billPayments", sourceId);
    }

    case "billVendors": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, billVendors);
      const name = str(
        String(body.name ?? body.vendor_name ?? body.organization ?? body.title ?? "").trim(),
      );
      if (!name) throw httpError(400, "Enter the vendor name");
      const email = str(body.email ?? body.primary_contact_email);
      const phone = str(body.phone);
      const rawJson = {
        id: Number(sourceId) || sourceId,
        vendorid: Number(sourceId) || sourceId,
        vendor_name: name,
        name,
        primary_contact_email: email,
        phone,
        ...vendorDetails(body, {}),
        vis_state: 0,
      };
      db.insert(billVendors)
        .values({
          sourceId,
          name,
          email,
          phone,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "billVendors", sourceId);
    }

    case "creditNotes": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, creditNotes);
      const numId = Number(sourceId) || 0;
      const clientSourceId = str(body.clientSourceId ?? body.clientid ?? body.customerid);
      const creditNumber = str(body.creditNumber ?? body.credit_number) ?? nextCreditNumber(db);
      const creditType = str(body.creditType ?? body.credit_type) ?? "goodwill";
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const math = computeDocumentLinesAndTotals(body, body.amount, compoundTaxes(db));
      const amountVal = fmt2(math.totalAmount);
      const dateVal = str(body.date ?? body.create_date ?? body.createDate) ?? today;
      const description = str(body.description ?? body.notes) ?? "Credit Note";

      const rawJson = {
        id: numId,
        creditid: numId,
        credit_number: creditNumber,
        accounting_systemid: accountingSystemId,
        clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
        create_date: dateVal,
        credit_type: creditType,
        currency_code: currency,
        amount: moneyObj(amountVal, currency),
        paid: moneyObj(amountVal, currency),
        status: "created",
        display_status: "created",
        payment_status: "unpaid",
        description,
        notes: str(body.notes) ?? "",
        terms: str(body.terms),
        ext_archive: 0,
        vis_state: 0,
      };

      db.insert(creditNotes)
        .values({
          sourceId,
          clientSourceId,
          creditNumber,
          creditType,
          description,
          notes: str(body.notes),
          terms: str(body.terms),
          amount: amountVal,
          paidAmount: "0.00",
          remainingAmount: amountVal,
          currencyCode: currency,
          date: dateVal,
          status: "created",
          displayStatus: "created",
          v3Status: "created",
          extArchive: 0,
          linesJson: math.lines,
          visibilityState: 0,
          rawJson,
        })
        .run();

      for (const l of math.lines) {
        db.insert(creditNoteLines)
          .values({
            creditNoteSourceId: sourceId,
            sourceId: String(l.position),
            name: l.name ?? "Credit",
            description: l.description,
            quantity: String(l.qty),
            unitCostAmount: formatUnitCost(l.unitCost),
            amount: fmt2(l.lineSubtotal),
            currencyCode: currency,
            taxName1: l.taxName1,
            taxAmount1: fmt2(l.taxAmount1),
            taxName2: l.taxName2,
            taxAmount2: fmt2(l.taxAmount2),
            rawJson: l,
          })
          .run();
      }

      if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }

      return getResource(db, "creditNotes", sourceId);
    }

    case "otherIncome":
    case "otherIncomes": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, otherIncomes);
      const categoryName =
        str(body.categoryName ?? body.category_name ?? body.category) ?? "Online Sales";
      const paymentType =
        str(body.paymentType ?? body.payment_type ?? body.type) ?? "Bank Transfer";
      const sourceName = str(body.sourceName ?? body.source ?? body.title) ?? "Other Income";
      const dateVal = str(body.date) ?? today;
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const amountVal = fmt2(body.amount ?? 0);
      const note = str(body.note ?? body.notes) ?? "";
      const rawJson = {
        id: Number(sourceId) || sourceId,
        incomeid: Number(sourceId) || sourceId,
        category_name: categoryName,
        payment_type: paymentType,
        source: sourceName,
        date: dateVal,
        amount: moneyObj(amountVal, currency),
        note,
        taxes: Array.isArray(body.taxes) ? body.taxes : [],
        vis_state: 0,
        updated: nowFb,
      };
      db.insert(otherIncomes)
        .values({
          sourceId,
          categoryName,
          paymentType,
          sourceName,
          date: dateVal,
          amount: amountVal,
          currencyCode: currency,
          note,
          taxesJson: Array.isArray(body.taxes) ? body.taxes : [],
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "otherIncomes", sourceId);
    }

    case "checkoutLinks": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, checkoutLinks);
      const name = str(body.name ?? body.title) ?? "Checkout Link";
      const amountVal = fmt2(body.amount ?? 0);
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      // Default slugs carry 16+ random characters so they cannot be guessed (public lookups
      // ignore custom slugs shorter than 16 characters and use the share token instead).
      const slug =
        str(body.urlSlug ?? body.url_slug) ??
        [
          name
            .toLowerCase()
            .replaceAll(/[^a-z0-9]+/g, "-")
            .replaceAll(/^-|-$/g, "")
            .slice(0, 40),
          randomSlugSuffix(),
        ]
          .filter(Boolean)
          .join("-");
      const rawJson = {
        id: sourceId,
        name,
        description: str(body.description),
        amount: moneyObj(amountVal, currency),
        currency_code: currency,
        active: Boolean(body.active ?? true),
        url_slug: slug,
        created_at: nowIso,
        vis_state: 0,
      };
      db.insert(checkoutLinks)
        .values({
          sourceId,
          name,
          description: str(body.description),
          amount: amountVal,
          currencyCode: currency,
          taxSourceId: str(body.taxSourceId),
          active: Boolean(body.active ?? true),
          urlSlug: slug,
          paymentsCount: 0,
          totalCollected: "0.00",
          createdAt: nowIso,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "checkoutLinks", sourceId);
    }

    case "invoiceProfiles":
    case "recurringProfiles": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, recurringProfiles);
      const clientSourceId = str(body.clientSourceId ?? body.customerid ?? body.clientid);
      const profileNumber =
        str(body.profileNumber ?? body.profile_number) ?? String(sourceId).padStart(7, "0");
      const frequency = str(body.frequency) ?? "m";
      const createDate = str(body.createDate ?? body.create_date) ?? today;
      const nextDate = str(body.nextDate ?? body.next_date ?? body.nextIssueDate) ?? createDate;
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const math = computeDocumentLinesAndTotals(body, body.amount, compoundTaxes(db));
      const rawJson = {
        id: Number(sourceId) || sourceId,
        profileid: Number(sourceId) || sourceId,
        customerid: clientSourceId,
        create_date: createDate,
        next_date: nextDate,
        frequency,
        amount: moneyObj(math.totalAmount, currency),
        currency_code: currency,
        description: str(body.description),
        notes: str(body.notes),
        terms: str(body.terms),
        lines: math.lines,
        vis_state: 0,
        ...(body.dueOffsetDays !== undefined
          ? { due_offset_days: Math.min(365, Math.max(0, Math.round(num(body.dueOffsetDays)))) }
          : {}),
      };
      db.insert(recurringProfiles)
        .values({
          sourceId,
          clientSourceId,
          profileNumber,
          status: str(body.status) ?? "active",
          createDate,
          nextDate,
          frequency,
          occurrences: Number(body.occurrences ?? 0),
          totalOccurrences: Number(body.totalOccurrences ?? 0),
          sendEmail: Boolean(body.sendEmail ?? true),
          includePdf: Boolean(body.includePdf ?? true),
          autoBill: Boolean(body.autoBill ?? false),
          description: str(body.description),
          notes: str(body.notes),
          terms: str(body.terms),
          poNumber: str(body.poNumber),
          discountValue: String(math.discountRate),
          discountTotal: fmt2(math.discountAmount),
          amount: fmt2(math.totalAmount),
          currencyCode: currency,
          presentationJson: body.presentation ?? null,
          linesJson: math.lines,
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "recurringProfiles", sourceId);
    }

    case "retainers": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, retainers);
      const clientSourceId = str(body.clientSourceId ?? body.clientid ?? body.customerid);
      const title = str(body.title ?? body.name ?? body.description) ?? "Monthly Retainer";
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const amountVal = fmt2(body.amount ?? 0);
      if (!(num(amountVal) > 0)) throw httpError(400, "Retainer fee must be greater than zero");
      const startDate = str(body.startDate ?? body.start_date) ?? today;
      const nextIssueDate = str(body.nextIssueDate ?? body.next_issue_date) ?? startDate;
      const rawJson = {
        id: sourceId,
        client_source_id: clientSourceId,
        title,
        status: str(body.status) ?? "active",
        frequency: str(body.frequency) ?? "monthly",
        start_date: startDate,
        next_issue_date: nextIssueDate,
        amount: moneyObj(amountVal, currency),
        currency_code: currency,
        vis_state: 0,
        ...retainerDeliveryRaw(body),
      };
      db.insert(retainers)
        .values({
          sourceId,
          clientSourceId,
          title,
          status: str(body.status) ?? "active",
          frequency: str(body.frequency) ?? "monthly",
          startDate,
          nextIssueDate,
          // The New Retainer form sends monthlyHours / excessRate.
          hoursBudget: str(body.hoursBudget ?? body.hours_budget ?? body.monthlyHours),
          rateAmount:
            str(body.rateAmount ?? body.rate_amount ?? body.excessRate) !== null
              ? fmt2(body.rateAmount ?? body.rate_amount ?? body.excessRate)
              : null,
          amount: amountVal,
          currencyCode: currency,
          description: str(body.description),
          notes: str(body.notes),
          terms: str(body.terms),
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "retainers", sourceId);
    }

    case "journalEntryAccounts": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, journalEntryAccounts);
      const accountName = str(body.accountName ?? body.account_name ?? body.name ?? body.title);
      const accountNumber = str(body.accountNumber ?? body.account_number);
      const accountType = normalizeAccountType(
        str(body.accountType ?? body.account_type ?? body.type),
      );
      if (!accountName) throw new Error("Account name is required");
      if (!accountNumber) throw new Error("Account number is required");
      if (!accountType)
        throw new Error("Account type must be one of asset, liability, equity, income or expense");
      const currency =
        str(body.currencyCode ?? body.currency_code) ?? loadReportBusinessInfo(db).baseCurrency;
      const rawJson = {
        id: Number(sourceId) || sourceId,
        accountid: Number(sourceId) || sourceId,
        account_name: accountName,
        account_number: accountNumber,
        account_type: accountType,
        balance: "0",
        created_at: nowFb,
        currency_code: currency,
        sub_accounts: [],
      };
      db.insert(journalEntryAccounts)
        .values({
          sourceId,
          accountNumber,
          name: accountName,
          accountName,
          accountType,
          balance: "0.00",
          currencyCode: currency,
          custom: true,
          createdAt: nowFb,
          subAccountsJson: [],
          rawJson,
        })
        .run();
      return getResource(db, "journalEntryAccounts", sourceId);
    }

    case "journalEntrySubAccounts": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, journalEntrySubAccounts);
      const parentAccountSourceId = str(
        body.parentAccountSourceId ?? body.parentid ?? body.accountSourceId,
      );
      const parent = parentAccountSourceId
        ? db
            .select()
            .from(journalEntryAccounts)
            .where(eq(journalEntryAccounts.sourceId, parentAccountSourceId))
            .get()
        : undefined;
      if (!parent) throw new Error("Parent account not found");
      const name = str(body.name ?? body.account_sub_name ?? body.title);
      if (!name) throw new Error("Sub-account name is required");
      const siblingCount = db
        .select({ id: journalEntrySubAccounts.id })
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.parentAccountSourceId, parent.sourceId))
        .all().length;
      const subAccountNumber =
        str(body.subAccountNumber ?? body.account_sub_number) ?? String(siblingCount + 1);
      const accountType =
        normalizeAccountType(parent.accountType) ??
        normalizeAccountType(str(body.accountType ?? body.account_type)) ??
        "expense";
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        parent.currencyCode ??
        loadReportBusinessInfo(db).baseCurrency;
      const rawJson = {
        id: Number(sourceId) || sourceId,
        sub_accountid: Number(sourceId) || sourceId,
        parentid: parentAccountSourceId,
        account_sub_name: name,
        account_sub_number: subAccountNumber,
        account_type: accountType,
        balance: "0",
        created_at: nowFb,
        currency_code: currency,
        custom: true,
        transaction_posted: false,
      };
      db.insert(journalEntrySubAccounts)
        .values({
          sourceId,
          parentAccountSourceId,
          subAccountNumber,
          name,
          accountType,
          balance: "0.00",
          currencyCode: currency,
          custom: true,
          transactionPosted: false,
          createdAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "journalEntrySubAccounts", sourceId);
    }

    case "manualJournalEntries": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, manualJournalEntries);
      const name = str(body.name ?? body.title) ?? "Manual Journal Entry";
      const description = str(body.description ?? body.notes) ?? "";
      const userEnteredDate = str(body.userEnteredDate ?? body.user_entered_date ?? body.date);
      if (!userEnteredDate || !/^\d{4}-\d{2}-\d{2}$/.test(userEnteredDate)) {
        throw new Error("Journal entry date is required (YYYY-MM-DD)");
      }
      const currency =
        str(body.currencyCode ?? body.currency_code) ?? loadReportBusinessInfo(db).baseCurrency;
      const rawLines = Array.isArray(body.lines ?? body.linesJson ?? body.details ?? body.entries)
        ? ((body.lines ?? body.linesJson ?? body.details ?? body.entries) as Array<
            Record<string, unknown>
          >)
        : [];

      const parsedLines = rawLines.map((l) => ({
        accountSourceId: str(
          l.accountSourceId ?? l.account_source_id ?? l.accountid ?? l.accountId,
        ),
        subAccountSourceId: str(
          l.subAccountSourceId ?? l.sub_account_source_id ?? l.sub_accountid ?? l.subAccountId,
        ),
        debit: round2(num(l.debit ?? l.debitAmount ?? l.debit_amount ?? 0)),
        credit: round2(num(l.credit ?? l.creditAmount ?? l.credit_amount ?? 0)),
        description: str(l.description ?? l.note) ?? description,
      }));

      const knownAccounts = new Set(
        db
          .select({ id: journalEntryAccounts.sourceId })
          .from(journalEntryAccounts)
          .all()
          .map((a) => a.id),
      );
      const knownSubs = new Map(
        db
          .select({
            id: journalEntrySubAccounts.sourceId,
            parent: journalEntrySubAccounts.parentAccountSourceId,
          })
          .from(journalEntrySubAccounts)
          .all()
          .map((a) => [a.id, a.parent]),
      );
      for (const [idx, l] of parsedLines.entries()) {
        if (!l.accountSourceId || !knownAccounts.has(l.accountSourceId)) {
          throw new Error(`Line ${idx + 1}: choose an account from the chart of accounts`);
        }
        if (l.subAccountSourceId && knownSubs.get(l.subAccountSourceId) !== l.accountSourceId) {
          throw new Error(`Line ${idx + 1}: sub-account does not belong to the selected account`);
        }
        if (l.debit < 0 || l.credit < 0 || (l.debit > 0 && l.credit > 0)) {
          throw new Error(`Line ${idx + 1}: enter either a debit or a credit (positive amounts)`);
        }
      }

      const totalDebit = round2(parsedLines.reduce((s, l) => s + l.debit, 0));
      const totalCredit = round2(parsedLines.reduce((s, l) => s + l.credit, 0));

      if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) >= 0.01) {
        throw new Error(
          `Manual journal entry must be balanced with debits == credits > 0 (got debit=${fmt2(totalDebit)}, credit=${fmt2(totalCredit)})`,
        );
      }

      const rawJson = {
        id: sourceId,
        name,
        description,
        user_entered_date: userEnteredDate,
        currency_code: currency,
        total_debit: fmt2(totalDebit),
        total_credit: fmt2(totalCredit),
        lines: parsedLines,
        created_at: nowFb,
        vis_state: 0,
      };

      db.insert(manualJournalEntries)
        .values({
          sourceId,
          name,
          description,
          userEnteredDate,
          currencyCode: currency,
          totalDebit: fmt2(totalDebit),
          totalCredit: fmt2(totalCredit),
          linesJson: parsedLines,
          createdAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      const allAccts = db.select().from(journalEntryAccounts).all();
      const acctMap = new Map(allAccts.map((a) => [a.sourceId, a]));
      const allSubs = db.select().from(journalEntrySubAccounts).all();
      const subMap = new Map(allSubs.map((s) => [s.sourceId, s]));

      for (let i = 0; i < parsedLines.length; i++) {
        const line = parsedLines[i];
        const detailId = `${sourceId}-${i + 1}`;
        const acct = line.accountSourceId ? acctMap.get(line.accountSourceId) : undefined;
        const sub = line.subAccountSourceId ? subMap.get(line.subAccountSourceId) : undefined;
        const balVal = round2(line.debit - line.credit);
        const detailRaw = {
          id: detailId,
          detailid: detailId,
          name,
          description: line.description,
          detail_type: "manual",
          user_entered_date: userEnteredDate,
          debit: line.debit > 0 ? moneyObj(line.debit, currency) : null,
          credit: line.credit > 0 ? moneyObj(line.credit, currency) : null,
          balance: moneyObj(balVal, currency),
          currency_code: currency,
          account: acct
            ? {
                id: Number(acct.sourceId) || acct.sourceId,
                accountid: Number(acct.sourceId) || acct.sourceId,
                account_name: acct.accountName ?? acct.name,
                account_number: acct.accountNumber,
                account_type: acct.accountType,
              }
            : null,
          sub_account: sub
            ? {
                id: Number(sub.sourceId) || sub.sourceId,
                sub_accountid: Number(sub.sourceId) || sub.sourceId,
                parentid: Number(sub.parentAccountSourceId) || sub.parentAccountSourceId,
                account_sub_name: sub.name,
                account_sub_number: sub.subAccountNumber,
              }
            : null,
          entry: {
            id: sourceId,
            entryid: sourceId,
          },
        };

        db.insert(journalEntryDetails)
          .values({
            sourceId: detailId,
            detailId,
            entryId: sourceId,
            accountSourceId: acct?.sourceId ?? line.accountSourceId,
            accountName: acct?.accountName ?? acct?.name ?? "Account",
            accountNumber: acct?.accountNumber ?? null,
            accountType: acct?.accountType ?? null,
            subAccountSourceId: sub?.sourceId ?? line.subAccountSourceId,
            subAccountName: sub?.name ?? null,
            subAccountNumber: sub?.subAccountNumber ?? null,
            userEnteredDate,
            name,
            description: line.description,
            detailType: "manual",
            debitAmount: line.debit > 0 ? fmt2(line.debit) : null,
            creditAmount: line.credit > 0 ? fmt2(line.credit) : null,
            balance: fmt2(balVal),
            currencyCode: currency,
            entryJson: detailRaw.entry,
            rawJson: detailRaw,
          })
          .run();
      }

      return getResource(db, "manualJournalEntries", sourceId);
    }

    case "clientContacts": {
      const clientSourceId = str(body.clientSourceId ?? body.clientid ?? body.userid);
      if (!clientSourceId) throw new Error("clientSourceId is required");
      if (!db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get())
        throw new Error("Client not found");
      const sourceId = `contact-${crypto.randomUUID()}`;
      const firstName = str(body.firstName ?? body.fname);
      const lastName = str(body.lastName ?? body.lname);
      const email = str(body.email);
      if (!firstName && !lastName && !email) throw new Error("A contact needs a name or an email");
      db.insert(clientContacts)
        .values({
          clientSourceId,
          sourceId,
          firstName,
          lastName,
          email,
          phone: str(body.phone ?? body.busPhone),
          mobilePhone: str(body.mobilePhone ?? body.mobPhone),
          isPrimary: Boolean(body.isPrimary),
          rawJson: { userid: sourceId, fname: firstName, lname: lastName, email },
        })
        .run();
      return getResource(db, "clientContacts", sourceId);
    }

    default:
      // Reject instead of silently writing an ad-hoc businessResources row that nothing reads.
      throw new Error(`Creating ${resource} through the resource API is not supported`);
  }
}

/** Transactional entry point: every statement of the write commits or rolls back together. */
export function updateTypedResource(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  rawBody: Body,
) {
  validateResourceBody(unwrapBody(rawBody));
  return inTransaction(db, () => {
    const tracked = resource === "items" ? itemTracksInventory(db, sourceId) : false;
    const updated = updateTypedResourceImpl(db, resource, sourceId, rawBody);
    afterInventoryWrite(
      db,
      resource,
      sourceId,
      resource === "items" && tracked !== itemTracksInventory(db, sourceId),
    );
    return updated;
  });
}

/**
 * The stock count of an item from a request body: undefined when the body doesn't set it, null to
 * stop tracking (`trackInventory: false`, or an empty `inventory`).
 */
function itemStockFromBody(body: Body): string | null | undefined {
  if (body.trackInventory === false || body.track_inventory === false) return null;
  const value = body.inventory ?? body.stock;
  if (value === undefined) return undefined;
  try {
    return normalizeStockInput(value);
  } catch (err) {
    throw httpError(400, (err as Error).message);
  }
}

function itemThresholdFromBody(body: Body): string | undefined {
  const value = body.lowStockThreshold ?? body.low_stock_threshold;
  if (value === undefined) return undefined;
  try {
    return normalizeThresholdInput(value);
  } catch (err) {
    throw httpError(400, (err as Error).message);
  }
}

function itemTracksInventory(db: DatabaseClient, sourceId: string): boolean {
  const row = db
    .select({ inventory: items.inventory })
    .from(items)
    .where(eq(items.sourceId, sourceId))
    .get();
  return Boolean(row) && stockOf(row!) !== null;
}

function updateTypedResourceImpl(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  rawBody: Body,
) {
  const existing = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
  if (!existing) return null;

  let body = unwrapBody(rawBody);
  assertRecordUpdatable(db, resource, sourceId, existing, body);
  const nowFb = fbTimestamp();
  const nowIso = new Date().toISOString();
  const prevRaw = isRecord(existing.rawJson) ? existing.rawJson : {};
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;

  switch (resource) {
    case "clients": {
      const organization =
        body.organization !== undefined
          ? str(body.organization)
          : (existing.organization as string | null);
      const firstName =
        (body.firstName ?? body.fname) !== undefined
          ? str(body.firstName ?? body.fname)
          : (existing.firstName as string | null);
      const lastName =
        (body.lastName ?? body.lname) !== undefined
          ? str(body.lastName ?? body.lname)
          : (existing.lastName as string | null);
      const email = body.email !== undefined ? str(body.email) : (existing.email as string | null);
      const busPhone =
        (body.busPhone ?? body.bus_phone ?? body.phone) !== undefined
          ? str(body.busPhone ?? body.bus_phone ?? body.phone)
          : (existing.busPhone as string | null);
      const mobPhone =
        (body.mobPhone ?? body.mob_phone) !== undefined
          ? str(body.mobPhone ?? body.mob_phone)
          : (existing.mobPhone as string | null);
      const pStreet =
        (body.pStreet ?? body.p_street ?? body.street) !== undefined
          ? str(body.pStreet ?? body.p_street ?? body.street)
          : (existing.pStreet as string | null);
      const pStreet2 =
        (body.pStreet2 ?? body.p_street2 ?? body.street2) !== undefined
          ? str(body.pStreet2 ?? body.p_street2 ?? body.street2)
          : (existing.pStreet2 as string | null);
      const pCity =
        (body.pCity ?? body.p_city ?? body.city) !== undefined
          ? str(body.pCity ?? body.p_city ?? body.city)
          : (existing.pCity as string | null);
      const pProvince =
        (body.pProvince ?? body.p_province ?? body.province) !== undefined
          ? str(body.pProvince ?? body.p_province ?? body.province)
          : (existing.pProvince as string | null);
      const pCode =
        (body.pCode ?? body.p_code ?? body.postalCode) !== undefined
          ? str(body.pCode ?? body.p_code ?? body.postalCode)
          : (existing.pCode as string | null);
      const pCountry =
        (body.pCountry ?? body.p_country ?? body.country) !== undefined
          ? str(body.pCountry ?? body.p_country ?? body.country)
          : (existing.pCountry as string | null);
      const currencyCode =
        (body.currencyCode ?? body.currency_code) !== undefined
          ? str(body.currencyCode ?? body.currency_code)
          : (existing.currencyCode as string | null);
      const note =
        (body.note ?? body.notes) !== undefined
          ? str(body.note ?? body.notes)
          : (existing.note as string | null);
      const language =
        body.language !== undefined
          ? (clientLanguage(body.language) ?? (existing.language as string | null))
          : (existing.language as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      if (!organization && !firstName && !lastName && !email) {
        throw httpError(400, "A client needs a name, a company name or an email address.");
      }

      // The client's own reminders and late fee (null clears them: Settings → Reminders applies).
      const clientReminders = remindersFromBody(body);
      const clientLateFee = lateFeeFromBody(body);
      const nextRaw = {
        ...prevRaw,
        ...(clientReminders !== undefined ? { late_reminders: clientReminders ?? [] } : {}),
        ...(clientLateFee !== undefined ? { late_fee: clientLateFee } : {}),
        organization: organization ?? "",
        fname: firstName ?? "",
        lname: lastName ?? "",
        email: email ?? "",
        bus_phone: busPhone ?? "",
        mob_phone: mobPhone ?? "",
        p_street: pStreet ?? "",
        p_street2: pStreet2 ?? "",
        p_city: pCity ?? "",
        p_province: pProvince ?? "",
        p_code: pCode ?? "",
        p_country: pCountry ?? "",
        currency_code: currencyCode ?? baseCurrency,
        language,
        note,
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };

      db.update(clients)
        .set({
          organization,
          firstName,
          lastName,
          email,
          phone: busPhone ?? mobPhone ?? (existing.phone as string | null),
          busPhone,
          mobPhone,
          pStreet,
          pStreet2,
          pCity,
          pProvince,
          pCode,
          pCountry,
          currencyCode,
          language,
          note,
          visibilityState,
          ...(clientReminders !== undefined ? { lateRemindersJson: clientReminders ?? [] } : {}),
          ...(clientLateFee !== undefined ? { lateFeeJson: clientLateFee } : {}),
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(clients.sourceId, sourceId))
        .run();
      syncSecondaryContacts(db, sourceId, body.contacts);
      // Turning reminders on or off for a client covers their unpaid invoices too (FreshBooks).
      if (clientReminders) applyClientRemindersToOpenInvoices(db, sourceId, clientReminders);

      return getResource(db, "clients", sourceId);
    }

    case "invoices": {
      const clientSourceId =
        str(body.clientSourceId ?? body.customerid ?? body.clientid) ??
        (existing.clientSourceId as string | null);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string | null) ??
        baseCurrency;
      const createDate =
        str(body.createDate ?? body.create_date) ?? (existing.createDate as string | null);
      const dueDate = str(body.dueDate ?? body.due_date) ?? (existing.dueDate as string | null);
      const invoiceNumber =
        str(body.invoiceNumber ?? body.invoice_number) ?? (existing.invoiceNumber as string | null);

      const hasLinesUpdate = Array.isArray(body.lines);
      const hasDiscountUpdate = DISCOUNT_KEYS.some((k) => body[k] !== undefined);
      // Lines or discount may be updated on their own: the other keeps its stored value.
      const linesInput = {
        ...body,
        ...(hasDiscountUpdate ||
        body.discountTotal !== undefined ||
        body.discount_total !== undefined
          ? {}
          : { discountValue: existing.discountValue, discountTotal: existing.discountTotal }),
        lines: hasLinesUpdate
          ? keepLateFeeMarks(body.lines as unknown[], existing.lines)
          : existing.lines,
      };

      const math =
        hasLinesUpdate || hasDiscountUpdate || body.amount !== undefined
          ? computeDocumentLinesAndTotals(
              linesInput,
              body.amount ?? existing.amount,
              compoundTaxes(db),
            )
          : null;

      const totalAmount = math ? math.totalAmount : num(existing.amount);
      // A percentage deposit leaves the late fee out (see computeDocumentLinesAndTotals).
      const depositBase = (
        math ?? computeDocumentLinesAndTotals(linesInput, existing.amount, compoundTaxes(db))
      ).depositBase;
      const discountRate = math ? math.discountRate : num(existing.discountValue);
      const discountAmount = math ? math.discountAmount : Math.abs(num(existing.discountTotal));

      const reqStatus = str(body.status ?? body.v3Status ?? body.displayStatus);
      let displayStatus = (existing.displayStatus as string | null) ?? "draft";
      if (reqStatus === "draft" || reqStatus === "1") displayStatus = "draft";
      else if (reqStatus === "sent" || reqStatus === "2") displayStatus = "sent";
      else if (reqStatus === "viewed" || reqStatus === "3") displayStatus = "viewed";

      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : ((existing.visibilityState as number | null) ?? 0);

      const style = documentStyleFields(body);
      const hasStyle = Object.keys(style).length > 0;
      const presentation = presentationWithStyle(
        isRecord(existing.presentationJson)
          ? existing.presentationJson
          : isRecord(prevRaw.presentation)
            ? prevRaw.presentation
            : {},
        style,
      );

      const projectLinkUpdate =
        (body.projectSourceId ?? body.project_id ?? body.projectid) !== undefined;
      const nextProjectSourceId = projectLinkUpdate
        ? str(body.projectSourceId ?? body.project_id ?? body.projectid)
        : null;
      // A payment schedule (checked against the new total) replaces a deposit; one already saved is kept
      // unless the request changes it, and must still add up when the invoice's amounts change.
      const givenSchedule = paymentScheduleFromBody(body, toMinor(depositBase));
      const keptSchedule = givenSchedule === undefined ? invoicePaymentSchedule(prevRaw) : null;
      if (keptSchedule && math && keptSchedule.mode === "amount") {
        const error = validatePaymentSchedule(keptSchedule, toMinor(depositBase));
        if (error) throw httpError(400, `${error} Update the payment schedule too.`);
      }
      const scheduleAfter = givenSchedule === undefined ? keptSchedule : givenSchedule;
      const deposit = scheduleAfter
        ? { percent: 0, amount: 0 }
        : (depositFromBody(body, depositBase, prevRaw) ?? depositKept(prevRaw, depositBase));
      // This invoice's reminders and late fee ("Settings for this invoice"), when the request sets them.
      const nextReminders = remindersFromBody(body);
      const nextLateFee = lateFeeFromBody(body);
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        ...depositRaw(deposit),
        ...(nextReminders !== undefined ? { late_reminders: nextReminders } : {}),
        ...(nextLateFee !== undefined ? { late_fee: nextLateFee } : {}),
        ...partialPaymentsRaw(body),
        ...onlinePaymentsRaw(body),
        ...(givenSchedule !== undefined
          ? { paymentSchedule: givenSchedule ?? undefined, payment_schedule: undefined }
          : {}),
        ...(projectLinkUpdate
          ? {
              projectSourceId: nextProjectSourceId,
              project_id: nextProjectSourceId
                ? Number(nextProjectSourceId) || nextProjectSourceId
                : null,
            }
          : {}),
        invoice_number: invoiceNumber,
        customerid: clientSourceId ? Number(clientSourceId) || clientSourceId : prevRaw.customerid,
        create_date: createDate,
        due_date: dueDate,
        currency_code: currency,
        discount_value: String(discountRate),
        discount_total: moneyObj(discountAmount > 0 ? -discountAmount : 0, currency),
        amount: moneyObj(totalAmount, currency),
        notes: body.notes !== undefined ? (str(body.notes) ?? "") : prevRaw.notes,
        terms: body.terms !== undefined ? (str(body.terms) ?? "") : prevRaw.terms,
        po_number:
          (body.poNumber ?? body.po_number) !== undefined
            ? str(body.poNumber ?? body.po_number)
            : prevRaw.po_number,
        description:
          body.description !== undefined ? (str(body.description) ?? "") : prevRaw.description,
        display_status: displayStatus,
        vis_state: visibilityState,
        updated: nowFb,
        ...style,
        ...(hasStyle ? { presentation } : {}),
        // When a draft is marked as sent (not emailed), so the invoice history can show it.
        ...(existing.displayStatus === "draft" && displayStatus !== "draft"
          ? { marked_sent_at: nowIso }
          : {}),
      };

      // A discount change re-spreads the discount over the lines, so each line's tax changes too:
      // rewrite the lines then as well, not only when new lines were sent.
      if ((hasLinesUpdate || hasDiscountUpdate) && math) {
        const numId = Number(sourceId) || 0;
        const oldLines = Array.isArray(existing.lines)
          ? (existing.lines as Array<Record<string, unknown>>)
          : [];
        const sentLinks =
          !hasLinesUpdate ||
          (body.lines as unknown[]).some(
            (l) =>
              isRecord(l) &&
              (l.modernTimeEntries !== undefined ||
                l.modern_time_entries !== undefined ||
                l.modernTimeEntriesJson !== undefined),
          );
        if (!sentLinks) {
          // A client that doesn't know about time links (older editor, API): a line keeps the time it
          // listed when it is still at the same position with the same name.
          math.lines.forEach((l, i) => {
            const old = oldLines[i];
            if (!old || (old.name ?? null) !== (l.name ?? null)) return;
            const ids = Array.isArray(old.modernTimeEntriesJson)
              ? (old.modernTimeEntriesJson as unknown[]).map(String)
              : [];
            if (ids.length && l.modernTimeEntries.length === 0) l.modernTimeEntries = ids;
            const oldRaw = isRecord(old.rawJson) ? old.rawJson : {};
            if (!l.projectSourceId && oldRaw.project_id)
              l.projectSourceId = String(oldRaw.project_id);
          });
        }
        const projectsBefore = projectsOnInvoice(db, sourceId);
        const rawLines = math.lines.map((l) => ({
          lineid: l.position,
          invoiceid: numId,
          taskno: l.position,
          type: Number(l.lineType) || 0,
          name: l.name ?? "",
          description: l.description ?? "",
          qty: String(l.qty),
          unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
          amount: moneyObj(l.lineSubtotal, currency),
          taxName1: l.taxName1,
          taxAmount1: String(l.taxRate1),
          taxName2: l.taxName2,
          taxAmount2: String(l.taxRate2),
          compounded_tax: l.compoundedTax,
          modern_time_entries: l.modernTimeEntries,
          ...(l.projectSourceId ? { project_id: l.projectSourceId } : {}),
          expenseid: l.expenseSourceId ? Number(l.expenseSourceId) || 0 : 0,
          // The catalog item the line sells (stock moves with it: src/server/repositories/inventory.ts).
          ...(l.itemSourceId ? { itemid: l.itemSourceId } : {}),
          ...(l.lateFee ? { late_fee: true } : {}),
          updated: nowFb,
        }));
        nextRaw.lines = rawLines;

        db.delete(invoiceLines).where(eq(invoiceLines.invoiceSourceId, sourceId)).run();
        for (let i = 0; i < math.lines.length; i++) {
          const l = math.lines[i];
          db.insert(invoiceLines)
            .values({
              invoiceSourceId: sourceId,
              sourceId: String(l.position),
              position: l.position,
              lineType: l.lineType,
              name: l.name,
              description: l.description,
              quantity: String(l.qty),
              unitCostAmount: formatUnitCost(l.unitCost),
              unitCostCurrencyCode: currency,
              amount: fmt2(l.lineSubtotal),
              currencyCode: currency,
              taxName1: l.taxName1,
              taxRate1: String(l.taxRate1),
              taxAmount1: fmt2(l.taxAmount1),
              taxName2: l.taxName2,
              taxRate2: String(l.taxRate2),
              taxAmount2: fmt2(l.taxAmount2),
              compoundedTax: l.compoundedTax,
              modernTimeEntriesJson: l.modernTimeEntries,
              expenseSourceId: l.expenseSourceId,
              itemSourceId: l.itemSourceId,
              taskSourceId: l.taskSourceId,
              updatedAt: nowFb,
              rawJson: rawLines[i],
            })
            .run();
        }

        // The time the lines list is what this invoice bills: time whose line was removed is unbilled
        // again, newly listed time is billed here (refused when it is billed elsewhere).
        const listed = new Set(math.lines.flatMap((l) => l.modernTimeEntries));
        const dropped = db
          .select({ id: timeEntries.sourceId })
          .from(timeEntries)
          .where(eq(timeEntries.invoiceSourceId, sourceId))
          .all()
          .map((r) => r.id)
          .filter((id) => !listed.has(id));
        const touched = new Set([...projectsBefore, ...releaseTimeEntries(db, dropped)]);
        linkTimeEntriesToInvoice(db, sourceId, Array.from(listed));
        for (const pid of projectsOnInvoice(db, sourceId)) touched.add(pid);
        for (const pid of touched) recomputeProjectTotals(db, pid);
      }

      db.update(invoices)
        .set({
          clientSourceId,
          invoiceNumber,
          createDate,
          dueDate,
          currencyCode: currency,
          description:
            body.description !== undefined
              ? str(body.description)
              : (existing.description as string | null),
          notes: body.notes !== undefined ? str(body.notes) : (existing.notes as string | null),
          terms: body.terms !== undefined ? str(body.terms) : (existing.terms as string | null),
          poNumber:
            (body.poNumber ?? body.po_number) !== undefined
              ? str(body.poNumber ?? body.po_number)
              : (existing.poNumber as string | null),
          discountValue: String(discountRate),
          discountTotal: fmt2(discountAmount > 0 ? -discountAmount : 0),
          amount: fmt2(totalAmount),
          ...depositColumns(deposit),
          displayStatus,
          status: reqStatus ?? (existing.status as string | null),
          ...(hasStyle ? { presentationJson: presentation } : {}),
          ...(nextReminders !== undefined ? { lateRemindersJson: nextReminders } : {}),
          ...(nextLateFee !== undefined ? { lateFeeJson: nextLateFee } : {}),
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(invoices.sourceId, sourceId))
        .run();

      // As in FreshBooks, a late fee edited on an invoice becomes the client's late fee for their
      // future invoices.
      if (nextLateFee && clientSourceId) {
        const c = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
        if (c) {
          const cRaw = isRecord(c.rawJson) ? { ...c.rawJson } : {};
          cRaw.late_fee = nextLateFee;
          db.update(clients)
            .set({ lateFeeJson: nextLateFee, rawJson: cRaw })
            .where(eq(clients.sourceId, clientSourceId))
            .run();
        }
      }

      // Recompute invoice paidAmount, outstanding, paymentStatus, v3Status without wiping partial payments!
      return recomputeInvoiceBalances(db, sourceId);
    }

    case "estimates": {
      const clientSourceId =
        str(body.clientSourceId ?? body.customerid ?? body.clientid) ??
        (existing.clientSourceId as string | null);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string | null) ??
        baseCurrency;
      const createDate =
        str(body.createDate ?? body.create_date) ?? (existing.createDate as string | null);
      const estimateNumber =
        str(body.estimateNumber ?? body.estimate_number) ??
        (existing.estimateNumber as string | null);

      const hasLinesUpdate = Array.isArray(body.lines);
      const hasDiscountUpdate = DISCOUNT_KEYS.some((k) => body[k] !== undefined);
      // Lines or discount may be updated on their own: the other keeps its stored value.
      const linesInput = {
        ...body,
        ...(hasDiscountUpdate ||
        body.discountTotal !== undefined ||
        body.discount_total !== undefined
          ? {}
          : { discountValue: existing.discountValue, discountTotal: existing.discountTotal }),
        lines: hasLinesUpdate ? body.lines : existing.lines,
      };

      const math =
        hasLinesUpdate || hasDiscountUpdate || body.amount !== undefined
          ? computeDocumentLinesAndTotals(
              linesInput,
              body.amount ?? existing.amount,
              compoundTaxes(db),
            )
          : null;

      const totalAmount = math ? math.totalAmount : num(existing.amount);
      const discountRate = math ? math.discountRate : num(existing.discountValue);
      const discountAmount = math ? math.discountAmount : Math.abs(num(existing.discountTotal));
      const uiStatus =
        str(body.uiStatus ?? body.ui_status ?? body.status) ??
        (existing.uiStatus as string | null) ??
        "draft";
      const displayStatus = uiStatus === "draft" ? "draft" : "sent";
      const style = documentStyleFields(body);
      const hasStyle = Object.keys(style).length > 0;
      const presentation = presentationWithStyle(
        isRecord(existing.presentationJson)
          ? existing.presentationJson
          : isRecord(prevRaw.presentation)
            ? prevRaw.presentation
            : {},
        style,
      );
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : ((existing.visibilityState as number | null) ?? 0);

      const deposit =
        depositFromBody(body, totalAmount, prevRaw) ?? depositKept(prevRaw, totalAmount);
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        ...depositRaw(deposit),
        estimate_number: estimateNumber,
        customerid: clientSourceId ? Number(clientSourceId) || clientSourceId : prevRaw.customerid,
        create_date: createDate,
        currency_code: currency,
        discount_value: String(discountRate),
        discount_total: moneyObj(discountAmount > 0 ? -discountAmount : 0, currency),
        amount: moneyObj(totalAmount, currency),
        ui_status: uiStatus,
        display_status: displayStatus,
        notes: body.notes !== undefined ? (str(body.notes) ?? "") : prevRaw.notes,
        terms: body.terms !== undefined ? (str(body.terms) ?? "") : prevRaw.terms,
        po_number:
          (body.poNumber ?? body.po_number) !== undefined
            ? str(body.poNumber ?? body.po_number)
            : prevRaw.po_number,
        description:
          body.description !== undefined ? (str(body.description) ?? "") : prevRaw.description,
        vis_state: visibilityState,
        updated: nowFb,
        ...style,
        ...(hasStyle ? { presentation } : {}),
      };
      const proposal = proposalFromBody(db, body);
      if (proposal) {
        nextRaw.rich_proposal = proposal.isProposal;
        nextRaw.proposalSections = proposal.sections;
        if (proposal.isProposal) nextRaw.documentType = "proposal";
        else if (nextRaw.documentType === "proposal") nextRaw.documentType = "estimate";
      }

      // A discount change re-allocates the discount over the lines, so their stored tax amounts change too.
      if ((hasLinesUpdate || hasDiscountUpdate) && math) {
        const numId = Number(sourceId) || 0;
        const rawLines = math.lines.map((l) => ({
          lineid: l.position,
          estimateid: numId,
          type: Number(l.lineType) || 0,
          name: l.name ?? "",
          description: l.description ?? "",
          qty: String(l.qty),
          unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
          amount: moneyObj(l.lineSubtotal, currency),
          taxName1: l.taxName1,
          taxAmount1: String(l.taxRate1),
          taxName2: l.taxName2,
          taxAmount2: String(l.taxRate2),
          compounded_tax: l.compoundedTax,
        }));
        nextRaw.lines = rawLines;

        db.delete(estimateLines).where(eq(estimateLines.estimateSourceId, sourceId)).run();
        for (let i = 0; i < math.lines.length; i++) {
          const l = math.lines[i];
          db.insert(estimateLines)
            .values({
              estimateSourceId: sourceId,
              sourceId: String(l.position),
              position: l.position,
              lineType: l.lineType,
              name: l.name,
              description: l.description,
              quantity: String(l.qty),
              unitCostAmount: formatUnitCost(l.unitCost),
              unitCostCurrencyCode: currency,
              amount: fmt2(l.lineSubtotal),
              currencyCode: currency,
              taxName1: l.taxName1,
              taxRate1: String(l.taxRate1),
              taxAmount1: fmt2(l.taxAmount1),
              taxName2: l.taxName2,
              taxRate2: String(l.taxRate2),
              taxAmount2: fmt2(l.taxAmount2),
              compoundedTax: l.compoundedTax,
              itemSourceId: l.itemSourceId,
              taskSourceId: l.taskSourceId,
              rawJson: rawLines[i],
            })
            .run();
        }
      }

      db.update(estimates)
        .set({
          clientSourceId,
          estimateNumber,
          createDate,
          currencyCode: currency,
          status: uiStatus,
          uiStatus,
          v3Status: uiStatus,
          displayStatus,
          description:
            body.description !== undefined
              ? str(body.description)
              : (existing.description as string | null),
          notes: body.notes !== undefined ? str(body.notes) : (existing.notes as string | null),
          terms: body.terms !== undefined ? str(body.terms) : (existing.terms as string | null),
          poNumber:
            (body.poNumber ?? body.po_number) !== undefined
              ? str(body.poNumber ?? body.po_number)
              : (existing.poNumber as string | null),
          discountValue: String(discountRate),
          discountTotal: fmt2(discountAmount > 0 ? -discountAmount : 0),
          amount: fmt2(totalAmount),
          ...(hasStyle ? { presentationJson: presentation } : {}),
          ...(proposal
            ? {
                isProposal: proposal.isProposal,
                proposalSectionsJson: proposal.isProposal ? proposal.sections : null,
              }
            : {}),
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(estimates.sourceId, sourceId))
        .run();

      return getResource(db, "estimates", sourceId);
    }

    case "payments": {
      if (body.amount !== undefined && !(num(body.amount) > 0))
        throw httpError(400, "Payment amount must be greater than 0");
      const amountVal = body.amount !== undefined ? fmt2(body.amount) : (existing.amount as string);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string) ??
        baseCurrency;
      const type = str(body.type) ?? (existing.type as string | null);
      const dateVal = str(body.date) ?? (existing.date as string | null);
      const note =
        (body.note ?? body.notes) !== undefined
          ? str(body.note ?? body.notes)
          : (existing.note as string | null);
      const invoiceSourceId =
        str(body.invoiceSourceId ?? body.invoiceid) ?? (existing.invoiceSourceId as string | null);
      const clientSourceId =
        str(body.clientSourceId ?? body.clientid) ?? (existing.clientSourceId as string | null);
      const previousInvoiceSourceId = (existing.invoiceSourceId as string | null) ?? null;
      if (invoiceSourceId) {
        const target = db
          .select()
          .from(invoices)
          .where(eq(invoices.sourceId, invoiceSourceId))
          .get();
        if (!target) throw httpError(404, "Invoice not found");
        assertPaymentCurrency(target.currencyCode || baseCurrency, currency);
      }
      if (existing.creditNoteSourceId) {
        // A payment made from a credit note spends that credit: an edit gets the same checks as creating it.
        if (invoiceSourceId !== previousInvoiceSourceId)
          throw httpError(
            400,
            "A payment from a credit note can't be moved to another invoice. Delete it and apply the credit again.",
          );
        const cn = db
          .select()
          .from(creditNotes)
          .where(eq(creditNotes.sourceId, String(existing.creditNoteSourceId)))
          .get();
        const oldAmount = round2(num(existing.amount));
        const newAmount = round2(num(amountVal));
        if (cn && newAmount > oldAmount) {
          const remaining = round2(num(cn.remainingAmount ?? cn.amount));
          if (newAmount - oldAmount > remaining)
            throw httpError(400, `The credit only has ${fmt2(remaining)} remaining`);
          const inv = invoiceSourceId
            ? db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get()
            : null;
          if (inv) {
            const outstanding = round2(
              num(formatInvoiceRow(inv, [], undefined, baseCurrency).outstanding),
            );
            if (newAmount - oldAmount > outstanding)
              throw httpError(400, `The invoice only has ${fmt2(outstanding)} outstanding`);
          }
        }
      }
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : ((existing.visibilityState as number | null) ?? 0);

      const nextRaw = {
        ...prevRaw,
        amount: moneyObj(amountVal, currency),
        type,
        date: dateVal,
        note: note ?? "",
        vis_state: visibilityState,
        updated: nowFb,
      };

      db.update(payments)
        .set({
          invoiceSourceId,
          clientSourceId,
          amount: amountVal,
          currencyCode: currency,
          type,
          date: dateVal,
          note,
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(payments.sourceId, sourceId))
        .run();

      if (existing.creditNoteSourceId) {
        recomputeCreditNoteBalance(db, String(existing.creditNoteSourceId));
      }
      // Moved to another invoice: the one it came from is owed again.
      if (previousInvoiceSourceId && previousInvoiceSourceId !== invoiceSourceId) {
        recomputeInvoiceBalances(db, previousInvoiceSourceId);
      }
      if (invoiceSourceId) {
        recomputeInvoiceBalances(db, invoiceSourceId);
      } else if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }
      return getResource(db, "payments", sourceId);
    }

    case "expenses": {
      const has = (...keys: string[]) => keys.some((k) => body[k] !== undefined);
      const vendor =
        body.vendor !== undefined ? str(body.vendor) : (existing.vendor as string | null);
      const notes =
        (body.notes ?? body.description) !== undefined
          ? str(body.notes ?? body.description)
          : (existing.notes as string | null);
      const categorySourceId =
        (body.categorySourceId ?? body.categoryid) !== undefined
          ? str(body.categorySourceId ?? body.categoryid)
          : (existing.categorySourceId as string | null);
      if (categorySourceId !== existing.categorySourceId)
        requireExpenseCategory(db, categorySourceId);
      const clientSourceId =
        (body.clientSourceId ?? body.clientid) !== undefined
          ? str(body.clientSourceId ?? body.clientid)
          : (existing.clientSourceId as string | null);
      const projectSourceId =
        (body.projectSourceId ?? body.projectid) !== undefined
          ? str(body.projectSourceId ?? body.projectid)
          : (existing.projectSourceId as string | null);
      const invoiceSourceId = has("invoiceSourceId", "invoiceid")
        ? str(body.invoiceSourceId ?? body.invoiceid)
        : (existing.invoiceSourceId as string | null);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string) ??
        baseCurrency;
      const dateVal = str(body.date) ?? (existing.date as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const markupPercent = has("markupPercent", "markup_percent")
        ? checkedMarkup(body.markupPercent ?? body.markup_percent ?? 0)
        : ((existing.markupPercent as string | null) ?? "0");
      const isDuplicate =
        (body.isDuplicate ?? body.isduplicate) !== undefined
          ? Boolean(body.isDuplicate ?? body.isduplicate)
          : Boolean(existing.isDuplicate);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : ((existing.visibilityState as number | null) ?? 0);
      // FreshBooks expense status: 0 not billable, 1 billable and unbilled, 2+ already invoiced (kept).
      const oldStatus = Number(existing.status ?? 0);
      const status = billable ? (oldStatus >= 2 ? oldStatus : 1) : 0;

      // Amount and taxes. Without tax fields the amount sent is the new total and the stored taxes stay.
      // With tax fields the taxes are rewritten, exactly like create: the amount is the total when
      // taxInclusive (the default), else the pre-tax subtotal.
      const oldTaxes = (Array.isArray(existing.taxes) ? existing.taxes : []) as Array<
        typeof expenseTaxes.$inferSelect
      >;
      const oldSlot = (slot: number) => oldTaxes.find((t) => t.slot === slot);
      const oldTaxMinor = oldTaxes.reduce((s, t) => s + toMinor(num(t.taxAmount)), 0);
      const oldTotal = num(existing.amount);
      const taxTouched = has(
        "taxName1",
        "taxPercent1",
        "taxRate1",
        "taxAmount1",
        "taxName2",
        "taxPercent2",
        "taxRate2",
        "taxAmount2",
      );
      let amountVal: string;
      let subtotal: number;
      let newTaxes: ExpenseTaxSlot[] | null = null;
      let compounded: boolean | undefined;
      if (taxTouched) {
        const taxInclusive =
          body.taxInclusive !== undefined
            ? body.taxInclusive !== false
            : expenseAmountsIncludeTax(db);
        const entered =
          body.amount !== undefined
            ? checkedAmount(body.amount, "Amount")
            : taxInclusive
              ? oldTotal
              : fromMinor(toMinor(oldTotal) - oldTaxMinor);
        const slot = (n: 1 | 2) => {
          const old = oldSlot(n);
          const nameKey = `taxName${n}`;
          const pctKeys = [`taxPercent${n}`, `taxRate${n}`];
          const amtKey = `taxAmount${n}`;
          const pctSent = pctKeys.some((k) => body[k] !== undefined);
          return {
            name: body[nameKey] !== undefined ? str(body[nameKey]) : (old?.taxName ?? null),
            percent: pctSent
              ? str(body[pctKeys[0]] ?? body[pctKeys[1]])
              : (old?.taxPercent ?? null),
            // A changed percent or amount recomputes the tax unless an amount is sent with it.
            amount:
              body[amtKey] !== undefined
                ? body[amtKey]
                : pctSent || body.amount !== undefined
                  ? null
                  : (old?.taxAmount ?? null),
          };
        };
        const amounts = expenseAmounts(
          entered,
          taxInclusive,
          [slot(1), slot(2)],
          compoundTaxes(db),
        );
        amountVal = fmt2(amounts.total);
        subtotal = amounts.subtotal;
        newTaxes = amounts.taxes;
        compounded = amounts.compounded;
      } else {
        amountVal =
          body.amount !== undefined
            ? fmt2(checkedAmount(body.amount, "Amount"))
            : (existing.amount as string);
        subtotal = fromMinor(toMinor(num(amountVal)) - oldTaxMinor);
        if (subtotal < 0) throw httpError(400, "The amount can't be less than the expense's tax");
      }

      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        vendor,
        notes: notes ?? "",
        categoryid: categorySourceId
          ? Number(categorySourceId) || categorySourceId
          : prevRaw.categoryid,
        clientid: clientSourceId ? Number(clientSourceId) || 0 : 0,
        projectid: projectSourceId ? Number(projectSourceId) || 0 : 0,
        amount: moneyObj(amountVal, currency),
        subtotalAmount: fmt2(subtotal),
        date: dateVal,
        billable,
        status,
        markup_percent: markupPercent,
        isduplicate: isDuplicate,
        vis_state: visibilityState,
        updated: nowFb,
      };
      if (newTaxes) {
        newTaxes.forEach((t, i) => {
          nextRaw[`taxName${i + 1}`] = t.name;
          nextRaw[`taxPercent${i + 1}`] = t.percent;
          nextRaw[`taxAmount${i + 1}`] = t.amount > 0 ? moneyObj(t.amount, currency) : null;
        });
        nextRaw.compounded_tax = compounded;
      }

      db.update(expenses)
        .set({
          vendor,
          notes,
          categorySourceId,
          clientSourceId,
          projectSourceId,
          invoiceSourceId,
          amount: amountVal,
          currencyCode: currency,
          date: dateVal,
          billable,
          status,
          markupPercent,
          isDuplicate,
          visibilityState,
          ...(compounded !== undefined ? { compoundedTax: compounded } : {}),
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(expenses.sourceId, sourceId))
        .run();

      if (newTaxes) writeExpenseTaxes(db, sourceId, currency, newTaxes);
      else if (currency !== existing.currencyCode) {
        db.update(expenseTaxes)
          .set({ currencyCode: currency })
          .where(eq(expenseTaxes.expenseSourceId, sourceId))
          .run();
      }

      // receiptFileSourceId: a file ID attaches it as the receipt (replacing the old one); null detaches it.
      if (body.receiptFileSourceId !== undefined)
        setExpenseReceipt(db, sourceId, str(body.receiptFileSourceId));

      return getResource(db, "expenses", sourceId);
    }

    case "expenseCategories": {
      // Rename, hide (visibilityState 2) or show again (0). Deleting goes through DELETE.
      const category =
        (body.category ?? body.name ?? body.title) !== undefined
          ? checkedCategoryName(db, body.category ?? body.name ?? body.title, sourceId)
          : (existing.category as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : ((existing.visibilityState as number | null) ?? 0);
      if (![0, 2].includes(visibilityState))
        throw httpError(400, "visibilityState must be 0 (shown) or 2 (hidden)");
      const isCogs =
        (body.isCogs ?? body.is_cogs) !== undefined
          ? Boolean(body.isCogs ?? body.is_cogs)
          : Boolean(existing.isCogs);
      const accountSourceId = mappedAccountFromBody(db, body, "expense");
      db.update(expenseCategories)
        .set({
          category,
          visibilityState,
          isCogs,
          ...(accountSourceId !== undefined ? { accountSourceId } : {}),
          updatedAt: nowFb,
          rawJson: {
            ...prevRaw,
            category,
            is_cogs: isCogs,
            vis_state: visibilityState,
            updated_at: nowFb,
          },
        })
        .where(eq(expenseCategories.sourceId, sourceId))
        .run();
      return getResource(db, "expenseCategories", sourceId);
    }

    case "items": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      if (!name) throw httpError(400, "Item name is required");
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const sku = body.sku !== undefined ? str(body.sku) : (existing.sku as string | null);
      // "0" / "" = no tax, like on create.
      const tax1In = body.tax1SourceId ?? body.tax1 ?? body.taxSourceId;
      const tax2In = body.tax2SourceId ?? body.tax2;
      const tax1 =
        tax1In !== undefined
          ? (str(tax1In) ?? "0")
          : ((existing.tax1SourceId as string | null) ?? "0");
      const tax2 =
        tax2In !== undefined
          ? (str(tax2In) ?? "0")
          : ((existing.tax2SourceId as string | null) ?? "0");
      const quantity =
        (body.quantity ?? body.qty) !== undefined
          ? str(body.quantity ?? body.qty)
          : (existing.quantity as string | null);
      const unitCostAmount =
        (body.unitCostAmount ?? body.unit_cost ?? body.unitCost ?? body.amount ?? body.rate) !==
        undefined
          ? fmt2(body.unitCostAmount ?? body.unit_cost ?? body.unitCost ?? body.amount ?? body.rate)
          : (existing.unitCostAmount as string | null);
      const currency =
        str(body.unitCostCurrencyCode ?? body.currencyCode) ??
        (existing.unitCostCurrencyCode as string | null) ??
        baseCurrency;
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);

      const stockIn = itemStockFromBody(body);
      const inventory =
        stockIn !== undefined ? stockIn : ((existing.inventory as string | null) ?? null);
      const threshold = itemThresholdFromBody(body);
      const nextRaw = {
        ...prevRaw,
        name,
        description,
        sku,
        inventory,
        ...(threshold !== undefined ? { low_stock_threshold: threshold } : {}),
        qty: quantity,
        unit_cost: moneyObj(unitCostAmount ?? 0, currency),
        tax1: Number(tax1) || (tax1 === "0" ? 0 : tax1),
        tax2: Number(tax2) || (tax2 === "0" ? 0 : tax2),
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };

      db.update(items)
        .set({
          name,
          description,
          sku,
          tax1SourceId: tax1,
          tax2SourceId: tax2,
          inventory,
          quantity,
          unitCostAmount,
          unitCostCurrencyCode: currency,
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(items.sourceId, sourceId))
        .run();
      return getResource(db, "items", sourceId);
    }

    case "taxes": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      const amount =
        (body.amount ?? body.rate) !== undefined
          ? str(body.amount ?? body.rate)
          : (existing.amount as string | null);
      const number =
        (body.number ?? body.taxNumber) !== undefined
          ? str(body.number ?? body.taxNumber)
          : (existing.number as string | null);
      const compound =
        body.compound !== undefined ? Boolean(body.compound) : Boolean(existing.compound);
      const nextRaw = { ...prevRaw, name, amount, number, compound, updated: nowFb };
      const accountSourceId = mappedAccountFromBody(db, body, "liability");
      const recoverable = recoverableFromBody(body);
      db.update(taxes)
        .set({
          name,
          amount,
          number,
          compound,
          ...(accountSourceId !== undefined ? { accountSourceId } : {}),
          ...(recoverable !== undefined ? { recoverable } : {}),
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(taxes.sourceId, sourceId))
        .run();
      return getResource(db, "taxes", sourceId);
    }

    case "projects": {
      const title =
        (body.title ?? body.name) !== undefined
          ? str(body.title ?? body.name)
          : (existing.title as string | null);
      if (!title) throw httpError(400, "Project name is required");
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const clientSourceId =
        (body.clientSourceId ?? body.client_id) !== undefined
          ? str(body.clientSourceId ?? body.client_id)
          : (existing.clientSourceId as string | null);
      const projectType =
        (body.projectType ?? body.project_type) !== undefined
          ? (normalizeProjectType(str(body.projectType ?? body.project_type)) ??
            (existing.projectType as string | null))
          : (existing.projectType as string | null);
      const billingMethod =
        (body.billingMethod ?? body.billing_method) !== undefined
          ? normalizeBillingMethod(str(body.billingMethod ?? body.billing_method))
          : (existing.billingMethod as string | null);
      const budgetSent =
        body.budget !== undefined ||
        body.budgetHours !== undefined ||
        body.budget_hours !== undefined;
      const budget = budgetSent
        ? projectBudgetSeconds(body)
        : existing.budget != null && existing.budget !== ""
          ? Number(existing.budget)
          : null;
      const fixedPriceIn =
        body.fixedPriceAmount ?? body.fixed_price ?? body.fixedPrice ?? body.flatRate;
      const fixedPriceAmount =
        fixedPriceIn !== undefined
          ? fmt2(fixedPriceIn)
          : (existing.fixedPriceAmount as string | null);
      const rateAmount =
        (body.rateAmount ?? body.rate) !== undefined
          ? fmt2(body.rateAmount ?? body.rate)
          : (existing.rateAmount as string | null);
      const dueDate =
        (body.dueDate ?? body.due_date) !== undefined
          ? str(body.dueDate ?? body.due_date)
          : (existing.dueDate as string | null);
      const projectManagerId =
        (body.projectManagerId ?? body.project_manager_id) !== undefined
          ? str(body.projectManagerId ?? body.project_manager_id)
          : (existing.projectManagerId as string | null);
      const complete =
        body.complete !== undefined ? Boolean(body.complete) : Boolean(existing.complete);
      const visIn = body.visibilityState ?? body.vis_state;
      // Archive = visibilityState 2 (or active: false); restore = visibilityState 0 (or active: true).
      const active =
        body.active !== undefined
          ? Boolean(body.active)
          : visIn !== undefined && visIn !== null
            ? Number(visIn) === 0
            : Boolean(existing.active ?? true);

      const nextRaw = {
        ...prevRaw,
        vis_state:
          visIn !== undefined && visIn !== null
            ? Number(visIn)
            : body.active === true
              ? 0
              : (prevRaw.vis_state ?? 0),
        title,
        description,
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        project_type: projectType,
        billing_method: billingMethod,
        fixed_price: fixedPriceAmount,
        rate: rateAmount,
        budget,
        due_date: dueDate,
        complete,
        active,
        updated_at: nowIso.slice(0, 19),
      };

      db.update(projects)
        .set({
          title,
          description,
          clientSourceId,
          projectType,
          billingMethod,
          fixedPriceAmount,
          flatRate: fixedPriceAmount,
          rateAmount,
          budget: budget !== null ? String(budget) : null,
          dueDate,
          complete,
          active,
          projectManagerId,
          ...(body.clientAccess !== undefined
            ? { clientAccess: Boolean(body.clientAccess) && Boolean(clientSourceId) }
            : {}),
          // null turns "Apply time to retainer" off, so check for the key rather than a value.
          ...(body.retainerId !== undefined || body.retainer_id !== undefined
            ? {
                retainerId: projectRetainerId(
                  db,
                  body.retainerId ?? body.retainer_id,
                  clientSourceId,
                ),
              }
            : {}),
          updatedAt: nowIso.slice(0, 19),
          rawJson: nextRaw,
        })
        .where(eq(projects.sourceId, sourceId))
        .run();
      // A flat price change or type change moves the billed status.
      recomputeProjectTotals(db, sourceId);
      return getResource(db, "projects", sourceId);
    }

    case "services": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        name,
        billable,
        vis_state: visibilityState ?? 0,
      };
      if (body.description !== undefined) nextRaw.description = str(body.description) ?? "";
      if ((body.tax1 ?? body.taxSourceId ?? body.tax_id) !== undefined)
        nextRaw.tax1 = str(body.tax1 ?? body.taxSourceId ?? body.tax_id);
      db.update(services)
        .set({ name, billable, visibilityState, rawJson: nextRaw })
        .where(eq(services.sourceId, sourceId))
        .run();
      if (body.rate !== undefined || body.amount !== undefined) {
        const rateVal = fmt2(body.rate ?? body.amount);
        const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
        db.delete(serviceRates).where(eq(serviceRates.serviceSourceId, sourceId)).run();
        db.insert(serviceRates)
          .values({
            serviceSourceId: sourceId,
            amount: rateVal,
            currencyCode: currency,
            rawJson: {
              service_rate: {
                rate: rateVal,
                service_id: Number(sourceId) || sourceId,
                business_id: loadReportBusinessInfo(db).businessSourceId,
              },
            },
          })
          .run();
      }
      return getResource(db, "services", sourceId);
    }

    case "tasks": {
      const name =
        (body.name ?? body.tname ?? body.title) !== undefined
          ? str(body.name ?? body.tname ?? body.title)
          : (existing.name as string | null);
      const description =
        (body.description ?? body.tdesc) !== undefined
          ? str(body.description ?? body.tdesc)
          : (existing.description as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const rateAmount =
        (body.rateAmount ?? body.rate ?? body.amount) !== undefined
          ? fmt2(body.rateAmount ?? body.rate ?? body.amount)
          : (existing.rateAmount as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw = {
        ...prevRaw,
        name,
        tname: name,
        description,
        tdesc: description,
        billable,
        rate: moneyObj(rateAmount ?? 0, baseCurrency),
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };
      db.update(tasks)
        .set({ name, description, billable, rateAmount, visibilityState, rawJson: nextRaw })
        .where(eq(tasks.sourceId, sourceId))
        .run();
      return getResource(db, "tasks", sourceId);
    }

    case "timeEntries": {
      body = withStartEndTimes(
        body,
        String(existing.localStartedAt ?? existing.startedAt ?? "").slice(0, 10),
      );
      const duration =
        body.duration !== undefined
          ? Math.round(num(body.duration))
          : (existing.duration as number | null);
      if (body.duration !== undefined && (!Number.isFinite(duration) || (duration ?? 0) < 0))
        throw httpError(400, "Duration can't be negative");
      const note =
        (body.note ?? body.notes ?? body.description) !== undefined
          ? str(body.note ?? body.notes ?? body.description)
          : (existing.note as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const billed = body.billed !== undefined ? Boolean(body.billed) : Boolean(existing.billed);
      const isLogged =
        (body.isLogged ?? body.is_logged) !== undefined
          ? Boolean(body.isLogged ?? body.is_logged)
          : Boolean(existing.isLogged);
      const activeTimer =
        (body.activeTimer ?? body.active_timer) !== undefined
          ? Boolean(body.activeTimer ?? body.active_timer)
          : Boolean(existing.activeTimer);
      const clientSourceId =
        (body.clientSourceId ?? body.client_id) !== undefined
          ? str(body.clientSourceId ?? body.client_id)
          : (existing.clientSourceId as string | null);
      const projectSourceId =
        (body.projectSourceId ?? body.project_id) !== undefined
          ? str(body.projectSourceId ?? body.project_id)
          : (existing.projectSourceId as string | null);
      const serviceSourceId =
        (body.serviceSourceId ?? body.service_id) !== undefined
          ? str(body.serviceSourceId ?? body.service_id)
          : (existing.serviceSourceId as string | null);
      const taskSourceId =
        (body.taskSourceId ?? body.task_id) !== undefined
          ? str(body.taskSourceId ?? body.task_id)
          : (existing.taskSourceId as string | null);
      const invoiceSourceId =
        (body.invoiceSourceId ?? body.invoice_id) !== undefined
          ? str(body.invoiceSourceId ?? body.invoice_id)
          : (existing.invoiceSourceId as string | null);

      // The date: a full timestamp, or a YYYY-MM-DD that keeps the entry's time of day.
      const prevStarted = (existing.startedAt as string | null) ?? null;
      const prevLocal =
        (existing.localStartedAt as string | null) ?? prevStarted?.replace(/Z$/, "") ?? null;
      const dateIn = str(body.startedAt ?? body.started_at ?? body.date ?? body.localStartedAt);
      let startedAt = prevStarted;
      let localStartedAt = prevLocal;
      if (dateIn) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateIn)) {
          const keepTime = (v: string | null) => (v && v.length > 10 ? v.slice(10) : "T12:00:00");
          startedAt = `${dateIn}${keepTime(prevStarted)}`;
          localStartedAt = `${dateIn}${keepTime(prevLocal)}`.replace(/Z$/, "");
        } else if (!Number.isNaN(Date.parse(dateIn))) {
          startedAt = dateIn;
          localStartedAt = dateIn.replace(/Z$/, "");
        } else {
          throw httpError(400, "Date must be YYYY-MM-DD or an ISO timestamp");
        }
      }

      // Billed time is locked: its invoice bills this duration, date and rate. Remove it from the invoice
      // (or delete the invoice) first. Time marked billed by hand is unlocked by marking it unbilled.
      // Time applied to a retainer isn't on an invoice: it stays editable, and its drawdown follows.
      const retainerTime = isRetainerTime(existing);
      if (existing.billed && !retainerTime) {
        const invoiceId = existing.invoiceSourceId as string | null;
        const onInvoice = invoiceId
          ? db
              .select({ v: invoices.visibilityState })
              .from(invoices)
              .where(eq(invoices.sourceId, invoiceId))
              .get()
          : undefined;
        const liveInvoice = onInvoice && Number(onInvoice.v ?? 0) !== 1;
        const changed: string[] = [];
        if (duration !== existing.duration) changed.push("duration");
        if (
          (startedAt ?? "").slice(0, 10) !== (prevStarted ?? "").slice(0, 10) ||
          (localStartedAt ?? "").slice(0, 10) !== (prevLocal ?? "").slice(0, 10)
        )
          changed.push("date");
        if (billable !== Boolean(existing.billable)) changed.push("billable flag");
        if (projectSourceId !== (existing.projectSourceId ?? null)) changed.push("project");
        if (serviceSourceId !== (existing.serviceSourceId ?? null)) changed.push("service");
        if (taskSourceId !== (existing.taskSourceId ?? null)) changed.push("task");
        if (clientSourceId !== (existing.clientSourceId ?? null)) changed.push("client");
        if (body.rate !== undefined || body.rateAmount !== undefined) changed.push("rate");
        if (liveInvoice && (!billed || invoiceSourceId !== invoiceId))
          changed.push("billed status");
        if (changed.length > 0 && (billed || liveInvoice)) {
          const where = liveInvoice ? `invoice ${invoiceLabel(db, invoiceId)}` : "an invoice";
          throw httpError(
            409,
            liveInvoice
              ? `This time is billed on ${where}, so its ${changed.join(", ")} can't change. Remove it from the invoice (or delete the invoice) first.`
              : `This time is marked billed, so its ${changed.join(", ")} can't change. Mark it unbilled first.`,
          );
        }
      }

      const nextRaw = {
        ...prevRaw,
        invoice_id: invoiceSourceId ? Number(invoiceSourceId) || invoiceSourceId : null,
        duration,
        note: note ?? "",
        billable,
        billed,
        is_logged: isLogged,
        started_at: startedAt,
        local_started_at: localStartedAt,
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
        service_id: serviceSourceId ? Number(serviceSourceId) || serviceSourceId : null,
        task_id: taskSourceId ? Number(taskSourceId) || taskSourceId : null,
        ...(body.applyToRetainer !== undefined
          ? { apply_to_retainer: Boolean(body.applyToRetainer) }
          : {}),
      };

      db.update(timeEntries)
        .set({
          duration,
          note,
          billable,
          billed,
          isLogged,
          activeTimer,
          startedAt,
          localStartedAt,
          clientSourceId,
          projectSourceId,
          serviceSourceId,
          taskSourceId,
          invoiceSourceId: billed ? invoiceSourceId : null,
          rawJson: nextRaw,
        })
        .where(eq(timeEntries.sourceId, sourceId))
        .run();

      // Re-apply to the retainer: a new client, project, date or "Apply to retainer" can change it.
      if (!billed || retainerTime) syncTimeEntryRetainer(db, sourceId);
      if (projectSourceId) recomputeProjectTotals(db, projectSourceId);
      if (existing.projectSourceId && existing.projectSourceId !== projectSourceId)
        recomputeProjectTotals(db, String(existing.projectSourceId));
      return getResource(db, "timeEntries", sourceId);
    }

    case "bills": {
      const amount =
        body.amount !== undefined
          ? fmt2(checkedAmount(body.amount, "Amount"))
          : (existing.amount as string | null);
      const status =
        body.status !== undefined ? str(body.status) : (existing.status as string | null);
      const notes = body.notes !== undefined ? str(body.notes) : (existing.notes as string | null);
      const dueDate =
        (body.dueDate ?? body.due_date) !== undefined
          ? str(body.dueDate ?? body.due_date)
          : (existing.dueDate as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw = { ...prevRaw, ...body, vis_state: visibilityState ?? 0 };
      if (visibilityState === 1 && existing.visibilityState !== 1) deleteBillPayments(db, sourceId);
      db.update(bills)
        .set({ amount, status, notes, dueDate, visibilityState, rawJson: nextRaw })
        .where(eq(bills.sourceId, sourceId))
        .run();
      // A new total changes what is still owed (and so the status).
      if (body.amount !== undefined) recomputeBillPaid(db, sourceId);
      return getResource(db, "bills", sourceId);
    }

    case "billVendors": {
      const name =
        (body.name ?? body.vendor_name ?? body.organization) !== undefined
          ? str(body.name ?? body.vendor_name ?? body.organization)
          : (existing.name as string | null);
      const email = body.email !== undefined ? str(body.email) : (existing.email as string | null);
      const phone = body.phone !== undefined ? str(body.phone) : (existing.phone as string | null);
      if (!name || !name.trim()) throw httpError(400, "Enter the vendor name");
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw = {
        ...prevRaw,
        name,
        vendor_name: name,
        email,
        primary_contact_email: email,
        phone,
        ...vendorDetails(body, prevRaw),
        vis_state: visibilityState ?? 0,
      };
      db.update(billVendors)
        .set({ name, email, phone, visibilityState, rawJson: nextRaw })
        .where(eq(billVendors.sourceId, sourceId))
        .run();
      return getResource(db, "billVendors", sourceId);
    }

    case "creditNotes": {
      const linkedInvoice = overpaymentInvoiceSourceId(
        existing as { creditType?: unknown; rawJson?: unknown },
      );
      if (linkedInvoice) {
        const amountChanged =
          body.amount !== undefined && toMinor(num(body.amount)) !== toMinor(num(existing.amount));
        const visChanged =
          (body.visibilityState ?? body.vis_state) !== undefined &&
          Number(body.visibilityState ?? body.vis_state) !== Number(existing.visibilityState ?? 0);
        if (amountChanged || visChanged) {
          throw httpError(
            409,
            `This credit is the overpayment on invoice #${invoiceLabel(db, linkedInvoice)}: it follows that invoice's payments. Edit or delete the payment there, or refund the credit.`,
          );
        }
      }
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const notes = body.notes !== undefined ? str(body.notes) : (existing.notes as string | null);
      const amount =
        body.amount !== undefined ? fmt2(body.amount) : (existing.amount as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw = { ...prevRaw, description, notes, vis_state: visibilityState ?? 0 };
      db.update(creditNotes)
        .set({ description, notes, amount, visibilityState, rawJson: nextRaw })
        .where(eq(creditNotes.sourceId, sourceId))
        .run();
      recomputeCreditNoteBalance(db, sourceId);
      return getResource(db, "creditNotes", sourceId);
    }

    case "otherIncome":
    case "otherIncomes": {
      const categoryName =
        (body.categoryName ?? body.category_name) !== undefined
          ? str(body.categoryName ?? body.category_name)
          : (existing.categoryName as string | null);
      const paymentType =
        (body.paymentType ?? body.payment_type) !== undefined
          ? str(body.paymentType ?? body.payment_type)
          : (existing.paymentType as string | null);
      const sourceName =
        (body.sourceName ?? body.source) !== undefined
          ? str(body.sourceName ?? body.source)
          : (existing.sourceName as string | null);
      const amount =
        body.amount !== undefined ? fmt2(body.amount) : (existing.amount as string | null);
      const date = body.date !== undefined ? str(body.date) : (existing.date as string | null);
      const note =
        (body.note ?? body.notes) !== undefined
          ? str(body.note ?? body.notes)
          : (existing.note as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw = {
        ...prevRaw,
        category_name: categoryName,
        payment_type: paymentType,
        source: sourceName,
        date,
        note,
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };
      db.update(otherIncomes)
        .set({
          categoryName,
          paymentType,
          sourceName,
          amount,
          date,
          note,
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(otherIncomes.sourceId, sourceId))
        .run();
      return getResource(db, "otherIncomes", sourceId);
    }

    case "checkoutLinks": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const amount =
        body.amount !== undefined ? fmt2(body.amount) : (existing.amount as string | null);
      const active = body.active !== undefined ? Boolean(body.active) : Boolean(existing.active);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const nextRaw = { ...prevRaw, name, description, active, vis_state: visibilityState ?? 0 };
      db.update(checkoutLinks)
        .set({ name, description, amount, active, visibilityState, rawJson: nextRaw })
        .where(eq(checkoutLinks.sourceId, sourceId))
        .run();
      return getResource(db, "checkoutLinks", sourceId);
    }

    case "invoiceProfiles":
    case "recurringProfiles": {
      const pick = (keys: string[], fallback: unknown): string | null => {
        const key = keys.find((k) => body[k] !== undefined);
        return key ? str(body[key]) : (fallback as string | null);
      };
      const description = pick(["description"], existing.description);
      const frequency = pick(["frequency"], existing.frequency);
      const status = pick(["status"], existing.status);
      const clientSourceId = pick(
        ["clientSourceId", "customerid", "clientid"],
        existing.clientSourceId,
      );
      const currencyCode =
        pick(["currencyCode", "currency_code"], existing.currencyCode) ?? baseCurrency;
      const createDate = pick(["createDate", "create_date"], existing.createDate);
      const nextDate = pick(["nextDate", "next_date", "nextIssueDate"], existing.nextDate);
      const notes = pick(["notes"], existing.notes);
      const terms = pick(["terms"], existing.terms);
      const poNumber = pick(["poNumber", "po_number"], existing.poNumber);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      // FreshBooks template options: email each invoice automatically (or leave drafts), attach the
      // PDF, stop after N invoices (0 = until stopped) and the payment terms in days.
      const sendEmail =
        body.sendEmail !== undefined
          ? Boolean(body.sendEmail)
          : (existing.sendEmail as boolean | null);
      const includePdf =
        body.includePdf !== undefined
          ? Boolean(body.includePdf)
          : (existing.includePdf as boolean | null);
      // Charge the client's saved card when each invoice is issued (src/server/payments/saved-cards.ts).
      const autoBill =
        body.autoBill !== undefined
          ? Boolean(body.autoBill)
          : (existing.autoBill as boolean | null);
      const totalOccurrences =
        body.totalOccurrences !== undefined
          ? Math.max(0, Math.round(num(body.totalOccurrences)))
          : (existing.totalOccurrences as number | null);
      const dueOffsetDays =
        body.dueOffsetDays !== undefined
          ? Math.min(365, Math.max(0, Math.round(num(body.dueOffsetDays))))
          : prevRaw.due_offset_days;

      // A new amount (or new lines) re-prices the template; a one-line template's line follows the amount,
      // so invoices generated from it bill the new amount.
      const existingLines = Array.isArray(existing.linesJson)
        ? (existing.linesJson as Array<Record<string, unknown>>)
        : [];
      const math = Array.isArray(body.lines)
        ? computeDocumentLinesAndTotals(body, body.amount, compoundTaxes(db))
        : body.amount !== undefined && existingLines.length <= 1
          ? computeDocumentLinesAndTotals(
              { description: str(existingLines[0]?.name) ?? description ?? undefined },
              body.amount,
            )
          : null;
      const amount = math
        ? fmt2(math.totalAmount)
        : body.amount !== undefined
          ? fmt2(body.amount)
          : (existing.amount as string | null);

      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        customerid: clientSourceId,
        create_date: createDate,
        next_date: nextDate,
        currency_code: currencyCode,
        amount: moneyObj(amount ?? 0, currencyCode),
        description,
        frequency,
        status,
        notes,
        terms,
        ...(math ? { lines: math.lines } : {}),
        vis_state: visibilityState ?? 0,
        due_offset_days: dueOffsetDays,
        // A new next issue date is the new day-of-month anchor for monthly schedules.
        anchor_day: nextDate !== existing.nextDate ? undefined : prevRaw.anchor_day,
        updated: nowFb,
      };
      db.update(recurringProfiles)
        .set({
          clientSourceId,
          currencyCode,
          createDate,
          nextDate,
          sendEmail,
          includePdf,
          autoBill,
          totalOccurrences,
          description,
          notes,
          terms,
          poNumber,
          frequency,
          status,
          amount,
          ...(math ? { linesJson: math.lines } : {}),
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(recurringProfiles.sourceId, sourceId))
        .run();
      return getResource(db, "recurringProfiles", sourceId);
    }

    case "retainers": {
      const title =
        (body.title ?? body.name) !== undefined
          ? str(body.title ?? body.name)
          : (existing.title as string | null);
      const status =
        body.status !== undefined ? str(body.status) : (existing.status as string | null);
      const amount =
        body.amount !== undefined ? fmt2(body.amount) : (existing.amount as string | null);
      const visibilityState =
        (body.visibilityState ?? body.vis_state) !== undefined
          ? Number(body.visibilityState ?? body.vis_state)
          : (existing.visibilityState as number | null);
      const pick = (keys: string[], fallback: unknown) => {
        const k = keys.find((key) => body[key] !== undefined);
        return k ? str(body[k]) : ((fallback as string | null) ?? null);
      };
      const clientSourceId = pick(["clientSourceId", "clientid"], existing.clientSourceId);
      const frequency = pick(["frequency"], existing.frequency);
      const startDate = pick(["startDate", "start_date"], existing.startDate);
      const nextIssueDate = pick(["nextIssueDate", "next_issue_date"], existing.nextIssueDate);
      const hoursBudget = pick(
        ["hoursBudget", "hours_budget", "monthlyHours"],
        existing.hoursBudget,
      );
      const rateIn = pick(["rateAmount", "rate_amount", "excessRate"], existing.rateAmount);
      const rateAmount = rateIn !== null ? fmt2(rateIn) : null;
      const description = pick(["description"], existing.description);
      const currencyCode = pick(["currencyCode", "currency_code"], existing.currencyCode);
      const nextRaw = {
        ...prevRaw,
        title,
        status,
        vis_state: visibilityState ?? 0,
        frequency,
        start_date: startDate,
        next_issue_date: nextIssueDate,
        ...retainerDeliveryRaw(body),
      };
      db.update(retainers)
        .set({
          title,
          status,
          amount,
          visibilityState,
          clientSourceId,
          frequency,
          startDate,
          nextIssueDate,
          hoursBudget,
          rateAmount,
          description,
          currencyCode,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(retainers.sourceId, sourceId))
        .run();
      return getResource(db, "retainers", sourceId);
    }

    case "journalEntryAccounts": {
      const accountName =
        (body.accountName ?? body.account_name ?? body.name ?? body.title) !== undefined
          ? str(body.accountName ?? body.account_name ?? body.name ?? body.title)
          : (existing.accountName as string | null);
      if (!accountName) throw new Error("Account name is required");
      const accountNumber =
        (body.accountNumber ?? body.account_number) !== undefined
          ? str(body.accountNumber ?? body.account_number)
          : (existing.accountNumber as string | null);
      if (!accountNumber) throw new Error("Account number is required");
      const typeIn = str(body.accountType ?? body.account_type ?? body.type);
      const accountType = typeIn
        ? normalizeAccountType(typeIn)
        : (existing.accountType as string | null);
      if (!accountType)
        throw new Error("Account type must be one of asset, liability, equity, income or expense");
      const currencyCode =
        str(body.currencyCode ?? body.currency_code) ?? (existing.currencyCode as string | null);
      db.update(journalEntryAccounts)
        .set({
          accountName,
          name: accountName,
          accountNumber,
          accountType,
          currencyCode,
          rawJson: {
            ...prevRaw,
            account_name: accountName,
            account_number: accountNumber,
            account_type: accountType,
          },
        })
        .where(eq(journalEntryAccounts.sourceId, sourceId))
        .run();
      return getResource(db, "journalEntryAccounts", sourceId);
    }

    case "journalEntrySubAccounts": {
      const name =
        (body.name ?? body.account_sub_name ?? body.title) !== undefined
          ? str(body.name ?? body.account_sub_name ?? body.title)
          : (existing.name as string | null);
      if (!name) throw new Error("Sub-account name is required");
      const subAccountNumber =
        (body.subAccountNumber ?? body.account_sub_number) !== undefined
          ? str(body.subAccountNumber ?? body.account_sub_number)
          : (existing.subAccountNumber as string | null);
      db.update(journalEntrySubAccounts)
        .set({
          name,
          subAccountNumber,
          rawJson: { ...prevRaw, account_sub_name: name, account_sub_number: subAccountNumber },
        })
        .where(eq(journalEntrySubAccounts.sourceId, sourceId))
        .run();
      return getResource(db, "journalEntrySubAccounts", sourceId);
    }

    case "serviceRates":
      // A service has a single rate row; updating replaces it.
      return createTypedResource(db, "serviceRates", {
        ...body,
        serviceSourceId:
          str(body.serviceSourceId ?? body.service_id) ?? sourceId.replace(/^services:/, ""),
      });

    case "bankConnections": {
      const pick = (camel: string, snake: string) =>
        body[camel] !== undefined || body[snake] !== undefined
          ? str(body[camel] ?? body[snake])
          : (existing[camel] as string | null);
      const nextRaw = { ...prevRaw, ...body };
      db.update(bankConnections)
        .set({
          institutionName: pick("institutionName", "institution_name"),
          accountName: pick("accountName", "account_name"),
          accountMask: pick("accountMask", "account_mask"),
          accountType: pick("accountType", "account_type"),
          currencyCode: pick("currencyCode", "currency_code"),
          balance:
            body.balance !== undefined ? fmt2(body.balance) : (existing.balance as string | null),
          status: body.status !== undefined ? str(body.status) : (existing.status as string | null),
          rawJson: nextRaw,
        })
        .where(eq(bankConnections.sourceId, sourceId))
        .run();
      return getResource(db, "bankConnections", sourceId);
    }

    case "clientContacts": {
      // A contact's client and primary flag stay as they are: the primary contact is the client itself.
      const pick = (keys: string[], current: unknown) => {
        const key = keys.find((k) => body[k] !== undefined);
        return key ? str(body[key]) : ((current as string | null) ?? null);
      };
      const firstName = pick(["firstName", "fname"], existing.firstName);
      const lastName = pick(["lastName", "lname"], existing.lastName);
      const email = pick(["email"], existing.email);
      if (!firstName && !lastName && !email) throw new Error("A contact needs a name or an email");
      db.update(clientContacts)
        .set({
          firstName,
          lastName,
          email,
          phone: pick(["phone", "busPhone"], existing.phone),
          mobilePhone: pick(["mobilePhone", "mobPhone"], existing.mobilePhone),
          rawJson: { ...prevRaw, fname: firstName, lname: lastName, email },
        })
        .where(eq(clientContacts.sourceId, sourceId))
        .run();
      return getResource(db, "clientContacts", sourceId);
    }

    default:
      // Reject instead of silently writing an ad-hoc businessResources row that nothing reads.
      throw new Error(`Updating ${resource} through the resource API is not supported`);
  }
}

/** Transactional entry point: every statement of the write commits or rolls back together. */
export function deleteTypedResource(db: DatabaseClient, resource: ResourceName, sourceId: string) {
  return inTransaction(db, () => {
    const res = deleteTypedResourceImpl(db, resource, sourceId);
    afterInventoryWrite(db, resource, sourceId);
    return res;
  });
}

function deleteTypedResourceImpl(db: DatabaseClient, resource: ResourceName, sourceId: string) {
  const existing = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
  assertRecordDeletable(db, resource, sourceId);
  const nowFb = fbTimestamp();

  switch (resource) {
    case "clients":
      return db
        .update(clients)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(clients.sourceId, sourceId))
        .run();
    case "invoices": {
      const paid = db
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.invoiceSourceId, sourceId),
            sql`coalesce(${payments.visibilityState}, 0) <> 1`,
          ),
        )
        .get();
      if (paid)
        throw httpError(
          409,
          "This invoice has payments recorded. Delete the payments first, or archive the invoice instead.",
        );
      const billedProjects = projectsOnInvoice(db, sourceId);
      const res = db
        .update(invoices)
        .set({ visibilityState: 1, status: "deleted", updatedAt: nowFb })
        .where(eq(invoices.sourceId, sourceId))
        .run();
      if (existing?.clientSourceId) recomputeClientBalances(db, String(existing.clientSourceId));
      // The time this invoice billed is unbilled again, so it can go on another invoice.
      const released = db
        .select({ id: timeEntries.sourceId })
        .from(timeEntries)
        .where(eq(timeEntries.invoiceSourceId, sourceId))
        .all();
      releaseTimeEntries(
        db,
        released.map((r) => r.id),
      );
      // Billed amounts (flat-rate lines too) drop this invoice.
      for (const pid of billedProjects) recomputeProjectTotals(db, pid);
      releaseInvoicedExpenses(db, sourceId);
      return res;
    }
    case "estimates":
      return db
        .update(estimates)
        .set({ visibilityState: 1, status: "deleted", updatedAt: nowFb })
        .where(eq(estimates.sourceId, sourceId))
        .run();
    case "payments": {
      const res = db
        .update(payments)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(payments.sourceId, sourceId))
        .run();
      if (existing?.creditNoteSourceId)
        recomputeCreditNoteBalance(db, String(existing.creditNoteSourceId));
      if (existing?.invoiceSourceId) recomputeInvoiceBalances(db, String(existing.invoiceSourceId));
      else if (existing?.clientSourceId)
        recomputeClientBalances(db, String(existing.clientSourceId));
      return res;
    }
    case "expenses":
      return db
        .update(expenses)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(expenses.sourceId, sourceId))
        .run();
    case "expenseCategories": {
      // A category still used by expenses can't be deleted (their reports would lose it): hide it
      // or move the expenses to another category first.
      const used = db
        .select({ n: sql<number>`count(*)` })
        .from(expenses)
        .where(
          and(
            eq(expenses.categorySourceId, sourceId),
            sql`coalesce(${expenses.visibilityState}, 0) <> 1`,
          ),
        )
        .get();
      const count = Number(used?.n ?? 0);
      if (count > 0) {
        throw httpError(
          409,
          `${count} expense${count === 1 ? " uses" : "s use"} this category. Move ${count === 1 ? "it" : "them"} to another category first, or hide the category instead.`,
        );
      }
      return db
        .update(expenseCategories)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(expenseCategories.sourceId, sourceId))
        .run();
    }
    case "items":
      return db
        .update(items)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(items.sourceId, sourceId))
        .run();
    case "taxes":
      return db.delete(taxes).where(eq(taxes.sourceId, sourceId)).run();
    case "projects": {
      // Soft delete: it shows in the deleted view and can be restored (visibilityState 0).
      const row = db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
      const raw = isRecord(row?.rawJson) ? { ...row!.rawJson, vis_state: 1 } : { vis_state: 1 };
      return db
        .update(projects)
        .set({ active: false, updatedAt: nowFb, rawJson: raw })
        .where(eq(projects.sourceId, sourceId))
        .run();
    }
    case "services":
      return db
        .update(services)
        .set({ visibilityState: 1 })
        .where(eq(services.sourceId, sourceId))
        .run();
    case "tasks":
      return db.update(tasks).set({ visibilityState: 1 }).where(eq(tasks.sourceId, sourceId)).run();
    case "timeEntries": {
      // Retainer time can be deleted: it only gives its hours back to the period.
      if (existing?.billed && !isRetainerTime(existing)) {
        const invoiceId = existing.invoiceSourceId as string | null;
        const inv = invoiceId
          ? db
              .select({ v: invoices.visibilityState })
              .from(invoices)
              .where(eq(invoices.sourceId, invoiceId))
              .get()
          : undefined;
        throw httpError(
          409,
          inv && Number(inv.v ?? 0) !== 1
            ? `This time is billed on invoice ${invoiceLabel(db, invoiceId)}. Remove it from the invoice (or delete the invoice) before deleting it.`
            : "This time is marked billed. Mark it unbilled before deleting it.",
        );
      }
      const res = db.delete(timeEntries).where(eq(timeEntries.sourceId, sourceId)).run();
      if (existing?.projectSourceId) recomputeProjectTotals(db, String(existing.projectSourceId));
      return res;
    }
    case "bills": {
      deleteBillPayments(db, sourceId);
      return db.update(bills).set({ visibilityState: 1 }).where(eq(bills.sourceId, sourceId)).run();
    }
    case "billPayments": {
      const res = db
        .update(billPayments)
        .set({ visibilityState: 1 })
        .where(eq(billPayments.sourceId, sourceId))
        .run();
      // The bill is owed again: paid, outstanding and status follow the payments it has left.
      if (existing?.billSourceId) recomputeBillPaid(db, String(existing.billSourceId));
      return res;
    }
    case "billVendors":
      return db
        .update(billVendors)
        .set({ visibilityState: 1 })
        .where(eq(billVendors.sourceId, sourceId))
        .run();
    case "creditNotes": {
      const cnRow = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      const linkedInvoice = cnRow ? overpaymentInvoiceSourceId(cnRow) : null;
      if (
        cnRow &&
        linkedInvoice &&
        (cnRow.visibilityState ?? 0) !== 1 &&
        !(isRecord(cnRow.rawJson) && cnRow.rawJson.overpayment_source === "freshbooks")
      ) {
        throw httpError(
          409,
          `This credit is the overpayment on invoice #${invoiceLabel(db, linkedInvoice)}. Delete or edit the payment on that invoice instead, or refund the credit.`,
        );
      }
      if (cnRow && creditRefunds(cnRow.rawJson).length > 0) {
        throw httpError(409, "This credit has refunds recorded. Delete the refunds first.");
      }
      const res = db
        .update(creditNotes)
        .set({ visibilityState: 1 })
        .where(eq(creditNotes.sourceId, sourceId))
        .run();
      if (existing?.clientSourceId) recomputeClientBalances(db, String(existing.clientSourceId));
      return res;
    }
    case "otherIncome":
    case "otherIncomes":
      return db
        .update(otherIncomes)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(otherIncomes.sourceId, sourceId))
        .run();
    case "checkoutLinks":
      return db
        .update(checkoutLinks)
        .set({ visibilityState: 1, active: false })
        .where(eq(checkoutLinks.sourceId, sourceId))
        .run();
    case "invoiceProfiles":
    case "recurringProfiles":
      return db
        .update(recurringProfiles)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(recurringProfiles.sourceId, sourceId))
        .run();
    case "retainers":
      return db
        .update(retainers)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(retainers.sourceId, sourceId))
        .run();
    case "manualJournalEntries": {
      // The entry's ledger lines go too, so it stops affecting every report.
      db.delete(journalEntryDetails)
        .where(
          and(
            eq(journalEntryDetails.entryId, sourceId),
            eq(journalEntryDetails.detailType, "manual"),
          ),
        )
        .run();
      return db
        .update(manualJournalEntries)
        .set({ visibilityState: 1 })
        .where(eq(manualJournalEntries.sourceId, sourceId))
        .run();
    }
    case "clientContacts":
      // Contacts have no archive state: deleting one removes it, as in FreshBooks.
      return db.delete(clientContacts).where(eq(clientContacts.sourceId, sourceId)).run();
    default:
      return db
        .update(businessResources)
        .set({ status: "deleted", visibilityState: 1, updatedAt: nowFb })
        .where(
          and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
        )
        .run();
  }
}

/**
 * A time entry typed as a start and end time (`startTime`, `endTime`, optional `date`): the same
 * entry as a start timestamp (`startedAt`, local time) and a `duration` in seconds. Other bodies are
 * returned unchanged.
 */
function withStartEndTimes(body: Body, fallbackDate: string): Body {
  const start = body.startTime ?? body.start_time;
  const end = body.endTime ?? body.end_time;
  if (start === undefined && end === undefined) return body;
  const dateIn = str(body.date ?? body.startedAt ?? body.started_at) ?? fallbackDate;
  const out = startEndToEntry(dateIn.slice(0, 10), start, end);
  if ("error" in out) throw httpError(400, out.error);
  const {
    startTime: _s,
    start_time: _s2,
    endTime: _e,
    end_time: _e2,
    date: _d,
    started_at: _sa,
    hours: _h,
    ...rest
  } = body;
  return { ...rest, startedAt: out.startedAt, duration: out.duration };
}

// ----------------------------------------------------------------------------
// Invoicing time and retainers
// ----------------------------------------------------------------------------

type ActionResult = { ok: boolean; error?: string; [key: string]: unknown };

/**
 * generate_invoice on time entries or a project: bills unbilled, billable, logged time with the shared
 * rate rule (src/shared/time-rates.ts), one line per entry (hours to 4 decimals x rate), and each
 * flat-rate project once at its fixed price (the line lists that project's time). `preview: true`
 * returns the lines without creating anything.
 * Body: timeEntryIds | clientSourceId | projectSourceId, rate (overrides hourly rates), rebill (bill a
 * flat-rate project that was already billed again), currencyCode, preview, extraLines (more invoice
 * lines for the same invoice, e.g. the project's billable expenses; they can't list time).
 */
function generateInvoiceFromTime(
  db: DatabaseClient,
  resource: string,
  sourceId: string,
  body: Body,
  today: string,
): ActionResult {
  const format = timeInvoiceFormat(body.format);
  if (!format)
    return {
      ok: false,
      error: "Invoice format must be detailed, grouped or simple",
    };
  const rawIds = body.timeEntryIds ?? body.sourceIds;
  const targetIds = Array.isArray(rawIds)
    ? (rawIds as unknown[]).map(String)
    : resource === "timeEntries" && sourceId && sourceId !== "all" && sourceId !== "new"
      ? [sourceId]
      : [];
  const projectFilter = resource === "projects" ? sourceId : str(body.projectSourceId);
  const clientFilter = str(body.clientSourceId);
  const rates = timeRateResolver(db);
  const clientOf = (te: { clientSourceId: string | null; projectSourceId: string | null }) =>
    te.clientSourceId ?? rates.project(te.projectSourceId)?.clientSourceId ?? null;

  const allTe = db
    .select()
    .from(timeEntries)
    .orderBy(asc(timeEntries.startedAt), asc(timeEntries.id))
    .all();
  // Only time that can be billed: not billed already (never twice), billable, logged (not a running
  // timer). This applies to explicit ids too.
  const billable = (t: (typeof allTe)[number]) =>
    !t.billed && t.billable !== false && !t.activeTimer && num(t.duration) > 0;
  const selected =
    targetIds.length > 0
      ? allTe.filter((t) => targetIds.includes(t.sourceId) && billable(t))
      : allTe.filter(
          (t) =>
            billable(t) &&
            (!clientFilter || clientOf(t) === clientFilter) &&
            (!projectFilter || t.projectSourceId === projectFilter),
        );
  if (targetIds.length > 0 && selected.length < targetIds.length) {
    const skipped = targetIds.length - selected.length;
    if (selected.length === 0) {
      return {
        ok: false,
        error:
          "None of the selected time can be invoiced: it is already billed, non-billable or still running.",
      };
    }
    if (!body.preview && body.skipUnbillable !== true) {
      return {
        ok: false,
        error: `${skipped} of the selected time ${skipped === 1 ? "entry is" : "entries are"} already billed, non-billable or still running. Deselect ${skipped === 1 ? "it" : "them"} and try again.`,
      };
    }
  }

  // Flat-rate projects bill their fixed price once; hourly time bills per entry.
  const flatIds = new Set<string>();
  for (const te of selected)
    if (te.projectSourceId && rates.rateFor(te).source === "flat") flatIds.add(te.projectSourceId);
  const filterProject = projectFilter ? rates.project(projectFilter) : undefined;
  if (projectFilter && !filterProject) return { ok: false, error: "Project not found" };
  if (filterProject && isFlatRateProject(filterProject) && targetIds.length === 0)
    flatIds.add(filterProject.sourceId);

  const extraLines = (Array.isArray(body.extraLines) ? (body.extraLines as unknown[]) : [])
    .filter(isRecord)
    .map(
      ({ modernTimeEntries: _t, modern_time_entries: _u, modernTimeEntriesJson: _v, ...l }) => l,
    );
  if (selected.length === 0 && flatIds.size === 0 && extraLines.length === 0) {
    return { ok: false, error: "No unbilled time entries selected to generate invoice" };
  }

  const clientIds = new Set<string>();
  for (const te of selected) {
    const c = clientOf(te);
    if (c) clientIds.add(c);
  }
  for (const pid of flatIds) {
    const c = rates.project(pid)?.clientSourceId;
    if (c) clientIds.add(c);
  }
  if (clientFilter) clientIds.add(clientFilter);
  if (clientIds.size > 1) {
    return {
      ok: false,
      error: "The selected time belongs to more than one client. Invoice one client at a time.",
    };
  }
  const clientSourceId = Array.from(clientIds)[0] ?? null;

  const explicitRate = num(body.rate) > 0 ? num(body.rate) : null;
  const hourly = selected.filter((te) => !(te.projectSourceId && flatIds.has(te.projectSourceId)));
  const unrated = hourly.filter((te) => rates.rateFor(te, explicitRate).rate <= 0);
  if (unrated.length > 0) {
    return {
      ok: false,
      error: `No hourly rate is set for ${unrated.length} time ${unrated.length === 1 ? "entry" : "entries"}. Set a rate on the project, service or team member, or a default hourly rate in Settings.`,
    };
  }

  const svcNames = new Map(
    db
      .select()
      .from(services)
      .all()
      .map((sv) => [sv.sourceId, sv.name ?? ""]),
  );
  const taskNames = new Map(
    format === "grouped"
      ? db
          .select({ sourceId: tasks.sourceId, name: tasks.name })
          .from(tasks)
          .all()
          .map((t) => [t.sourceId, t.name ?? ""])
      : [],
  );
  type GenLine = {
    name: string;
    description: string;
    qty: number;
    unitCost: number;
    amount: number;
    modernTimeEntries: string[];
    projectSourceId: string | null;
    rateSource: string;
  };
  const lines: GenLine[] = [];
  const alreadyBilled: Array<{ projectSourceId: string; title: string; billedAmount: string }> = [];
  for (const pid of flatIds) {
    const p = rates.project(pid)!;
    const price = num(p.fixedPriceAmount ?? p.flatRate);
    if (!(price > 0))
      return {
        ok: false,
        error: `Set a flat-rate price on "${p.title ?? "the project"}" before invoicing it.`,
      };
    if (num(p.billedAmount) > 0 && body.rebill !== true) {
      alreadyBilled.push({
        projectSourceId: pid,
        title: p.title ?? "",
        billedAmount: fmt2(p.billedAmount),
      });
      continue;
    }
    lines.push({
      name: p.title || "Flat-rate project",
      description: "Flat-rate project",
      qty: 1,
      unitCost: price,
      amount: round2(price),
      // The fixed price covers the project's logged time: link it so it is billed too.
      modernTimeEntries: selected
        .filter((te) => te.projectSourceId === pid)
        .map((te) => te.sourceId),
      projectSourceId: pid,
      rateSource: "flat",
    });
  }
  // Detailed: a line per entry. Grouped: a line per project and service (or task). Simple: a line per
  // project. Entries at different rates never share a line, so a line is always hours x one rate.
  const groups = new Map<string, GenLine & { dates: string[]; details: string[] }>();
  for (const te of hourly) {
    const { rate, source } = rates.rateFor(te, explicitRate);
    const p = rates.project(te.projectSourceId);
    const svc =
      (te.serviceSourceId ? svcNames.get(te.serviceSourceId) : "") ||
      (format === "grouped" && te.taskSourceId ? taskNames.get(te.taskSourceId) : "") ||
      "";
    const date = (te.localStartedAt || te.startedAt || "").slice(0, 10);
    // Settings → Time Tracking → Round time: each entry is billed rounded up.
    const dur = rates.billedSeconds(Number(te.duration ?? 0));
    const hours = entryHours(dur);
    if (format === "detailed") {
      lines.push({
        name: [p?.title, svc].filter(Boolean).join(" — ") || "Time Tracking Services",
        description: te.note || `Logged time on ${date}`,
        qty: hours,
        unitCost: rate,
        amount: timeEntryValue(dur, rate),
        modernTimeEntries: [te.sourceId],
        projectSourceId: te.projectSourceId ?? null,
        rateSource: source,
      });
      continue;
    }
    const key = [
      te.projectSourceId ?? "",
      format === "grouped" ? (te.serviceSourceId ?? `task:${te.taskSourceId ?? ""}`) : "",
      rate,
    ].join("|");
    let g = groups.get(key);
    if (!g) {
      g = {
        name:
          format === "grouped"
            ? [p?.title, svc].filter(Boolean).join(" — ") || "Time Tracking Services"
            : p?.title || "Time Tracking Services",
        description: "",
        qty: 0,
        unitCost: rate,
        amount: 0,
        modernTimeEntries: [],
        projectSourceId: te.projectSourceId ?? null,
        rateSource: source,
        dates: [],
        details: [],
      };
      groups.set(key, g);
      lines.push(g);
    }
    // Hours to 4 decimals per entry (as the detailed lines), so the line's hours add up exactly.
    g.qty = Math.round((g.qty + hours) * 10000) / 10000;
    g.modernTimeEntries.push(te.sourceId);
    if (date) g.dates.push(date);
    g.details.push([date, `${fmtHours(hours)} h`, te.note].filter(Boolean).join(" · "));
  }
  for (const g of groups.values()) {
    g.amount = lineAmountMinor(g.qty, g.unitCost) / 100;
    const from = g.dates.reduce((a, b) => (b < a ? b : a), g.dates[0] ?? "");
    const to = g.dates.reduce((a, b) => (b > a ? b : a), g.dates[0] ?? "");
    const n = g.modernTimeEntries.length;
    g.description =
      format === "grouped"
        ? g.details.join("\n")
        : `${n} time ${n === 1 ? "entry" : "entries"}${from ? (from === to ? ` on ${from}` : ` from ${from} to ${to}`) : ""}`;
  }
  const genLines: GenLine[] = lines.map((l) => {
    const {
      dates: _d,
      details: _x,
      ...line
    } = l as GenLine & { dates?: unknown; details?: unknown };
    return line;
  });

  const client = clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
    : undefined;
  const currencyCode =
    str(body.currencyCode) ?? client?.currencyCode ?? loadReportBusinessInfo(db).baseCurrency;
  const total = fromMinor(genLines.reduce((sum, l) => sum + toMinor(l.amount), 0));

  if (body.preview === true) {
    return {
      ok: true,
      preview: {
        clientSourceId,
        currencyCode,
        format,
        lines: genLines,
        total,
        entriesCount: genLines.reduce((n, l) => n + l.modernTimeEntries.length, 0),
        alreadyBilled,
      },
    };
  }
  if (alreadyBilled.length > 0) {
    const a = alreadyBilled[0];
    return {
      ok: false,
      code: "already_billed",
      alreadyBilled,
      error: `"${a.title}" is a flat-rate project that was already billed ${a.billedAmount}. Send rebill: true to bill the full flat rate again.`,
    };
  }
  if (genLines.length === 0 && extraLines.length === 0)
    return { ok: false, error: "No unbilled time entries selected to generate invoice" };

  const newInvoice = createTypedResource(db, "invoices", {
    clientSourceId,
    currencyCode,
    createDate: today,
    dueDate: today,
    status: "draft",
    lines: [...genLines.map(({ amount: _a, rateSource: _r, ...l }) => l), ...extraLines],
  }) as Record<string, unknown>;

  return { ok: true, data: newInvoice, invoiceSourceId: String(newInvoice.sourceId) };
}

/**
 * "Apply time to retainer" on a project: the retainer it applies its time to, which must be one of
 * the project's client's retainers. Empty/null turns it off.
 */
function projectRetainerId(
  db: DatabaseClient,
  value: unknown,
  clientSourceId: string | null,
): string | null {
  const id = str(value);
  if (!id) return null;
  const r = db.select().from(retainers).where(eq(retainers.sourceId, id)).get();
  if (!r || (r.visibilityState ?? 0) === 1) throw httpError(400, "Retainer not found");
  if (!clientSourceId || r.clientSourceId !== clientSourceId)
    throw httpError(400, "A project can only apply its time to its own client's retainer");
  return id;
}

/**
 * A retainer's invoice delivery options, kept in its raw JSON: "Send invoices automatically"
 * (sendEmail), include the PDF (includePdf) and the number of invoices (numberOfInvoices; 0 = no end).
 */
function retainerDeliveryRaw(body: Body): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const send = body.sendEmail ?? body.send_email;
  if (send !== undefined) out.send_email = send === true || send === "true";
  const pdf = body.includePdf ?? body.include_pdf;
  if (pdf !== undefined) out.include_pdf = pdf !== false && pdf !== "false";
  const total = body.numberOfInvoices ?? body.totalOccurrences ?? body.total_occurrences;
  if (total !== undefined) {
    const n = Math.floor(num(total));
    if (n < 0 || n > 1000) throw httpError(400, "Number of invoices must be between 0 and 1000");
    out.total_occurrences = n;
  }
  return out;
}

// ----------------------------------------------------------------------------
// Real Workflow Actions (executeResourceAction)
// ----------------------------------------------------------------------------

/**
 * Runs a resource action. Every action except the ones that send email runs in a
 * single database transaction, so a failure part-way leaves nothing half-written.
 */
export async function executeResourceAction(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
  body: Body = {},
  options: ResourceWriteOptions = {},
) {
  if (action === "send_by_email" || action === "share_link") {
    const result = await executeAsyncResourceAction(db, resource, sourceId, action, body, options);
    if (resource === "invoices") inTransaction(db, () => syncInvoiceInventory(db, sourceId));
    return result;
  }
  return inTransaction(db, () => {
    const result = executeSyncResourceAction(db, resource, sourceId, action, body, options);
    if (resource === "invoices") syncInvoiceInventory(db, sourceId);
    return result;
  });
}

async function executeAsyncResourceAction(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
  body: Body = {},
  options: ResourceWriteOptions = {},
) {
  const actor = options.actor ?? null;
  const nowFb = fbTimestamp();
  const nowIso = new Date().toISOString();
  const bizInfoForAction = loadReportBusinessInfo(db);
  const today = businessToday(bizInfoForAction);
  const baseCurrency = bizInfoForAction.baseCurrency;

  switch (action) {
    case "send_by_email": {
      const entityType =
        resource === "invoices"
          ? "invoice"
          : resource === "estimates"
            ? "estimate"
            : resource === "creditNotes"
              ? "credit_note"
              : "general";
      const sentRecord = await sendEmail(db, {
        entityType,
        entitySourceId: sourceId,
        clientSourceId: str(body.clientSourceId),
        toEmail: str(body.toEmail ?? body.to ?? body.email),
        ccEmail: str(body.ccEmail ?? body.cc),
        subject: str(body.subject),
        body: str(body.body ?? body.message),
        attachPdf: Boolean(body.attachPdf ?? true),
        fileAttachments: options.emailAttachments?.map((a) => ({
          filename: a.filename,
          mediaType: a.mediaType,
          buffer: Buffer.from(a.bytes),
        })),
      });

      if (resource === "invoices") {
        const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
        if (inv) {
          const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
          if (inv.status === "draft" || inv.v3Status === "draft" || Number(raw.status) === 1) {
            raw.status = 2;
            raw.display_status = "sent";
            raw.sentid = 1;
            db.update(invoices)
              .set({
                displayStatus: "sent",
                sentId: "1",
                status: "sent",
                v3Status: "sent",
                rawJson: raw,
              })
              .where(eq(invoices.sourceId, sourceId))
              .run();
          }
          const updated = recomputeInvoiceBalances(db, sourceId);
          return { ok: true, data: updated, email: sentRecord };
        }
      } else if (resource === "estimates") {
        const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
        if (est) {
          const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
          const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
          logs.push({
            id: logs.length + 1,
            estimateid: Number(sourceId) || sourceId,
            event: "Sent",
            status: 2,
            display_status: "sent",
            created_at: nowFb,
            ...auditStamp(actor, nowIso),
          });
          raw.status = 2;
          raw.display_status = "sent";
          raw.ui_status = "sent";
          raw.audit_logs = logs;
          db.update(estimates)
            .set({
              status: "sent",
              displayStatus: "sent",
              uiStatus: "sent",
              v3Status: "sent",
              auditLogsJson: logs,
              updatedAt: nowFb,
              rawJson: raw,
            })
            .where(eq(estimates.sourceId, sourceId))
            .run();
          return { ok: true, data: getResource(db, "estimates", sourceId), email: sentRecord };
        }
      }

      return { ok: true, data: getResource(db, resource, sourceId), email: sentRecord };
    }

    case "share_link": {
      if (resource === "invoices") {
        const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
        if (inv && (inv.status === "draft" || inv.v3Status === "draft")) {
          await executeResourceAction(db, "invoices", sourceId, "mark_sent", body, options);
        }
      }
      return {
        ok: true,
        share_url: `#/${resource === "invoices" ? "invoices" : resource}/${sourceId}`,
        data: getResource(db, resource, sourceId),
      };
    }

    default:
      return { ok: false, error: `Unknown action ${action}` };
  }
}

/** Payments are in the invoice's currency: balances add them up without converting. */
function assertPaymentCurrency(invoiceCurrency: string, paymentCurrency: string) {
  if (invoiceCurrency.toUpperCase() !== paymentCurrency.toUpperCase()) {
    throw httpError(
      400,
      `The invoice is in ${invoiceCurrency.toUpperCase()}: record the payment in ${invoiceCurrency.toUpperCase()}, not ${paymentCurrency.toUpperCase()}`,
    );
  }
}

function executeSyncResourceAction(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
  body: Body = {},
  options: ResourceWriteOptions = {},
) {
  const actor = options.actor ?? null;
  const nowFb = fbTimestamp();
  const nowIso = new Date().toISOString();
  const bizInfoForAction = loadReportBusinessInfo(db);
  const today = businessToday(bizInfoForAction);
  const baseCurrency = bizInfoForAction.baseCurrency;

  switch (action) {
    case "mark_sent": {
      if (resource === "invoices") {
        const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
        if (!inv) return { ok: false, error: "Invoice not found" };
        const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
        raw.status = 2;
        raw.display_status = "sent";
        raw.sentid = 1;
        db.update(invoices)
          .set({
            displayStatus: "sent",
            sentId: "1",
            status: "sent",
            v3Status: "sent",
            updatedAt: nowFb,
            rawJson: raw,
          })
          .where(eq(invoices.sourceId, sourceId))
          .run();
        const updated = recomputeInvoiceBalances(db, sourceId);
        return { ok: true, data: updated };
      }
      if (resource === "estimates") {
        const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
        if (!est) return { ok: false, error: "Estimate not found" };
        const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
        const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
        logs.push({
          id: logs.length + 1,
          estimateid: Number(sourceId) || sourceId,
          event: "Sent",
          status: 2,
          display_status: "sent",
          created_at: nowFb,
          ...auditStamp(actor, nowIso),
        });
        raw.status = 2;
        raw.display_status = "sent";
        raw.ui_status = "sent";
        raw.audit_logs = logs;
        db.update(estimates)
          .set({
            status: "sent",
            displayStatus: "sent",
            uiStatus: "sent",
            v3Status: "sent",
            auditLogsJson: logs,
            updatedAt: nowFb,
            rawJson: raw,
          })
          .where(eq(estimates.sourceId, sourceId))
          .run();
        return { ok: true, data: getResource(db, "estimates", sourceId) };
      }
      return { ok: true, data: getResource(db, resource, sourceId) };
    }

    case "accept":
    case "decline": {
      const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
      if (!est) return { ok: false, error: "Estimate not found" };
      const isAccept = action === "accept";
      const nextUiStatus = isAccept ? "accepted" : "declined";
      const nextStatusInt = isAccept ? 5 : 4;
      const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
      // Staff accepting in the app records a staff action on the client's behalf, never a client signature.
      const onBehalfOfClient = isAccept && body.onBehalfOfClient === true;
      if (onBehalfOfClient) {
        raw.acceptedOnBehalfOfClient = {
          actorUserId: actor?.userSourceId ?? null,
          actorName: actor?.name ?? str(body.actorName),
          acceptedAt: nowIso,
        };
      }
      const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
      logs.push({
        id: logs.length + 1,
        estimateid: Number(sourceId) || sourceId,
        event: isAccept
          ? onBehalfOfClient
            ? "Accepted on behalf of client"
            : "Accepted"
          : "Declined",
        status: nextStatusInt,
        display_status: isAccept ? "sent" : "declined",
        accepted: isAccept,
        onBehalfOfClient,
        created_at: nowFb,
        ...auditStamp(actor, nowIso),
      });
      raw.status = nextStatusInt;
      raw.ui_status = nextUiStatus;
      raw.accepted = isAccept;
      raw.audit_logs = logs;

      db.update(estimates)
        .set({
          accepted: isAccept,
          uiStatus: nextUiStatus,
          v3Status: nextUiStatus,
          status: nextUiStatus,
          displayStatus: isAccept ? "sent" : "declined",
          auditLogsJson: logs,
          updatedAt: nowFb,
          rawJson: raw,
        })
        .where(eq(estimates.sourceId, sourceId))
        .run();

      return { ok: true, data: getResource(db, "estimates", sourceId) };
    }

    case "convert_to_invoice": {
      const est = getResource(db, "estimates", sourceId) as
        | ReturnType<typeof formatEstimateRow>
        | undefined;
      if (!est) return { ok: false, error: "Estimate not found" };
      // One estimate converts to one invoice. Converting again is allowed only once that invoice is deleted.
      const converted = db
        .select({ sourceId: invoices.sourceId, invoiceNumber: invoices.invoiceNumber })
        .from(invoices)
        .where(
          and(
            eq(invoices.estimateSourceId, sourceId),
            sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
          ),
        )
        .get();
      if (converted) {
        throw httpError(
          409,
          `This estimate has already been converted to invoice ${converted.invoiceNumber ?? converted.sourceId}.`,
        );
      }

      const newInvoice = createTypedResource(
        db,
        "invoices",
        {
          clientSourceId: est.clientSourceId,
          currencyCode: est.currencyCode,
          description: est.description,
          notes: est.notes,
          terms: est.terms,
          poNumber: est.poNumber,
          discountValue: est.discountValue,
          ...depositCopied(est.rawJson),
          estimateSourceId: est.sourceId,
          presentation: est.presentationJson,
          ...documentStyleFields(isRecord(est.rawJson) ? est.rawJson : {}),
          lines: est.lines.map((l) => ({
            name: l.name,
            description: l.description,
            qty: l.quantity,
            unitCost: l.unitCostAmount,
            taxName1: l.taxName1,
            taxRate1: l.taxRate1,
            taxName2: l.taxName2,
            taxRate2: l.taxRate2,
            compoundedTax: l.compoundedTax,
          })),
        },
        options,
      ) as Record<string, unknown>;

      const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
      const existingInvLinks = Array.isArray(est.invoiceIdsJson) ? [...est.invoiceIdsJson] : [];
      existingInvLinks.push({
        invoiceid: Number(newInvoice.sourceId) || newInvoice.sourceId,
        status: 1,
        vis_state: 0,
      });
      const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
      logs.push({
        id: logs.length + 1,
        estimateid: Number(sourceId) || sourceId,
        event: "Invoiced",
        status: 6,
        display_status: "sent",
        accepted: Boolean(est.accepted),
        invoiced: true,
        created_at: nowFb,
        ...auditStamp(actor, nowIso),
      });

      raw.status = 6;
      raw.ui_status = "invoiced";
      raw.invoiced = true;
      raw.invoices = existingInvLinks;
      raw.audit_logs = logs;

      db.update(estimates)
        .set({
          invoiced: true,
          uiStatus: "invoiced",
          v3Status: "invoiced",
          status: "6",
          invoiceIdsJson: existingInvLinks,
          auditLogsJson: logs,
          updatedAt: nowFb,
          rawJson: raw,
        })
        .where(eq(estimates.sourceId, sourceId))
        .run();

      return {
        ok: true,
        data: newInvoice,
        invoiceSourceId: String(newInvoice.sourceId),
        estimate: getResource(db, "estimates", sourceId),
      };
    }

    case "duplicate": {
      const orig = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
      if (!orig) return { ok: false, error: `${resource} not found` };

      if (resource === "invoices") {
        const lines = Array.isArray(orig.lines) ? orig.lines : [];
        const dup = createTypedResource(db, "invoices", {
          clientSourceId: orig.clientSourceId,
          currencyCode: orig.currencyCode,
          description: orig.description,
          notes: orig.notes,
          terms: orig.terms,
          poNumber: orig.poNumber,
          discountValue: orig.discountValue,
          ...depositCopied(orig.rawJson),
          // The payment schedule, its dates moved as far as the issue date moved.
          ...scheduleCopied(orig.rawJson, orig.createDate, today),
          createDate: today,
          dueDate: today,
          status: "draft",
          lines: lines.map((l: Record<string, unknown>) => ({
            name: l.name,
            description: l.description,
            qty: l.quantity ?? l.qty ?? 1,
            unitCost: l.unitCostAmount ?? l.unitCost ?? 0,
            taxName1: l.taxName1,
            taxRate1: l.taxRate1,
            taxName2: l.taxName2,
            taxRate2: l.taxRate2,
            compoundedTax: l.compoundedTax,
          })),
        }) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      if (resource === "estimates") {
        const lines = Array.isArray(orig.lines) ? orig.lines : [];
        const dup = createTypedResource(db, "estimates", {
          clientSourceId: orig.clientSourceId,
          currencyCode: orig.currencyCode,
          description: orig.description,
          notes: orig.notes,
          terms: orig.terms,
          poNumber: orig.poNumber,
          discountValue: orig.discountValue,
          ...depositCopied(orig.rawJson),
          createDate: today,
          status: "draft",
          uiStatus: "draft",
          lines: lines.map((l: Record<string, unknown>) => ({
            name: l.name,
            description: l.description,
            qty: l.quantity ?? l.qty ?? 1,
            unitCost: l.unitCostAmount ?? l.unitCost ?? 0,
            taxName1: l.taxName1,
            taxRate1: l.taxRate1,
            taxName2: l.taxName2,
            taxRate2: l.taxRate2,
            compoundedTax: l.compoundedTax,
          })),
        }) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      if (resource === "expenses") {
        const dup = createTypedResource(
          db,
          "expenses",
          {
            vendor: orig.vendor,
            notes: orig.notes,
            categorySourceId: orig.categorySourceId,
            clientSourceId: orig.clientSourceId,
            projectSourceId: orig.projectSourceId,
            currencyCode: orig.currencyCode,
            amount: orig.amount,
            date: today,
            billable: orig.billable,
          },
          options,
        ) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      const copyBody = { ...orig };
      delete copyBody.id;
      delete copyBody.sourceId;
      const dup = createTypedResource(db, resource, copyBody) as Record<string, unknown>;
      return { ok: true, data: dup, sourceId: String(dup?.sourceId ?? "") };
    }

    case "archive":
    case "restore":
    case "undelete": {
      const targetVis = action === "archive" ? 2 : 0;
      const existing = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
      if (!existing) return { ok: false, error: "Record not found" };

      if (resource === "projects") {
        updateTypedResource(db, "projects", sourceId, { active: targetVis === 0 });
      } else {
        const raw = isRecord(existing.rawJson) ? { ...existing.rawJson } : {};
        raw.vis_state = targetVis;
        raw.ext_archive = targetVis === 2 ? 1 : 0;

        if (resource === "invoices") {
          const restoredStatus =
            targetVis === 0 && existing.status === "deleted"
              ? (existing.v3Status as string) || "sent"
              : (existing.status as string);
          db.update(invoices)
            .set({
              visibilityState: targetVis,
              status: restoredStatus,
              updatedAt: nowFb,
              rawJson: raw,
            })
            .where(eq(invoices.sourceId, sourceId))
            .run();
          if (existing.clientSourceId) recomputeClientBalances(db, String(existing.clientSourceId));
        } else if (resource === "estimates") {
          const restoredStatus =
            targetVis === 0 && existing.status === "deleted"
              ? (existing.uiStatus as string) || "draft"
              : (existing.status as string);
          db.update(estimates)
            .set({
              visibilityState: targetVis,
              status: restoredStatus,
              updatedAt: nowFb,
              rawJson: raw,
            })
            .where(eq(estimates.sourceId, sourceId))
            .run();
        } else {
          updateTypedResource(db, resource, sourceId, { visibilityState: targetVis });
        }
      }

      return { ok: true, data: getResource(db, resource, sourceId) };
    }

    case "apply_credit": {
      const invoiceSourceId =
        resource === "invoices" ? sourceId : str(body.invoiceSourceId ?? body.invoiceid);
      if (!invoiceSourceId)
        return { ok: false, error: "invoiceSourceId is required to apply credit" };

      const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
      if (!inv) return { ok: false, error: "Invoice not found" };

      let creditNoteSourceId =
        resource === "creditNotes" ? sourceId : str(body.creditNoteSourceId ?? body.creditid);

      if (!creditNoteSourceId && inv.clientSourceId) {
        const availableCredit = db
          .select()
          .from(creditNotes)
          .where(
            and(
              eq(creditNotes.clientSourceId, inv.clientSourceId),
              sql`${creditNotes.visibilityState} IS NOT 1`,
            ),
          )
          .orderBy(asc(creditNotes.date), asc(creditNotes.id))
          .all()
          .find(
            (cn) =>
              num(cn.remainingAmount ?? cn.amount) > 0 &&
              (cn.currencyCode || baseCurrency).toUpperCase() ===
                (inv.currencyCode || baseCurrency).toUpperCase(),
          );
        creditNoteSourceId = availableCredit?.sourceId ?? null;
      }

      if (!creditNoteSourceId) return { ok: false, error: "No available credit note found" };
      const cn = db
        .select()
        .from(creditNotes)
        .where(eq(creditNotes.sourceId, creditNoteSourceId))
        .get();
      if (!cn || (cn.visibilityState ?? 0) === 1)
        return { ok: false, error: "Credit note not found" };
      if (cn.clientSourceId && inv.clientSourceId && cn.clientSourceId !== inv.clientSourceId) {
        return { ok: false, error: "That credit belongs to another client" };
      }

      const maxCredit = num(cn.remainingAmount ?? cn.amount);
      const maxInvoice = num(inv.outstanding);
      const requested =
        body.amount !== undefined ? num(body.amount) : Math.min(maxCredit, maxInvoice);
      const applyAmount = round2(Math.min(requested, maxCredit, maxInvoice));

      if (applyAmount <= 0) {
        return { ok: false, error: "No remaining credit or invoice balance to apply" };
      }

      const payment = createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId ?? cn.clientSourceId,
        creditNoteSourceId: cn.sourceId,
        fromCredit: true,
        type: "Credit",
        amount: fmt2(applyAmount),
        currencyCode: inv.currencyCode || cn.currencyCode || baseCurrency,
        date: today,
        note: isOverpaymentCreditType(cn.creditType)
          ? `Applied overpayment credit #${cn.creditNumber || cn.sourceId}`
          : `Applied Credit Note #${cn.creditNumber || cn.sourceId}`,
      });

      return {
        ok: true,
        data: getResource(db, "invoices", inv.sourceId),
        creditNote: getResource(db, "creditNotes", cn.sourceId),
        payment,
      };
    }

    case "refund_credit": {
      // FreshBooks: refund a client's credit. Reduces the credit and pays the money back out of cash.
      if (resource !== "creditNotes")
        return { ok: false, error: "Refunds are recorded on a credit" };
      const cn = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (!cn || (cn.visibilityState ?? 0) === 1) throw httpError(404, "Credit not found");
      const currency = (cn.currencyCode || baseCurrency).toUpperCase();
      const remainingMinor = Math.max(0, toMinor(num(cn.amount)) - creditUsage(db, cn).usedMinor);
      const requested = body.amount !== undefined ? num(body.amount) : fromMinor(remainingMinor);
      const amountMinor = toMinor(requested);
      if (!(amountMinor > 0)) throw httpError(400, "Refund amount must be greater than 0");
      if (amountMinor > remainingMinor) {
        throw httpError(
          400,
          `The credit only has ${fromMinor(remainingMinor).toFixed(2)} ${currency} remaining`,
        );
      }
      const dateVal = str(body.date) ?? today;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateVal))
        throw httpError(400, "Enter the refund date as YYYY-MM-DD");
      const refunds = creditRefunds(cn.rawJson);
      const nextId = String(refunds.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1);
      const refund = {
        id: nextId,
        amount: fromMinor(amountMinor).toFixed(2),
        date: dateVal,
        method: str(body.method ?? body.type),
        note: str(body.note ?? body.notes),
        createdAt: nowIso,
      };
      const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
      raw.refunds = [...refunds, refund];
      db.update(creditNotes).set({ rawJson: raw }).where(eq(creditNotes.sourceId, sourceId)).run();
      return { ok: true, data: recomputeCreditNoteBalance(db, sourceId), refund };
    }

    case "delete_refund": {
      if (resource !== "creditNotes")
        return { ok: false, error: "Refunds are recorded on a credit" };
      const cn = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (!cn) throw httpError(404, "Credit not found");
      const refundId = str(body.refundId ?? body.id);
      const refunds = creditRefunds(cn.rawJson);
      if (!refundId || !refunds.some((r) => r.id === refundId))
        throw httpError(404, "Refund not found");
      const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
      raw.refunds = refunds.filter((r) => r.id !== refundId);
      db.update(creditNotes).set({ rawJson: raw }).where(eq(creditNotes.sourceId, sourceId)).run();
      return { ok: true, data: recomputeCreditNoteBalance(db, sourceId) };
    }

    case "start_timer": {
      const existing =
        sourceId !== "new"
          ? db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get()
          : undefined;
      if (existing) {
        const raw = isRecord(existing.rawJson) ? { ...existing.rawJson } : {};
        raw.is_logged = false;
        raw.started_at = nowIso;
        raw.timer = { id: Number(sourceId) || 1, is_running: true };
        db.update(timeEntries)
          .set({
            isLogged: false,
            activeTimer: true,
            startedAt: nowIso,
            rawJson: raw,
          })
          .where(eq(timeEntries.sourceId, sourceId))
          .run();
        return { ok: true, data: getResource(db, "timeEntries", sourceId) };
      }
      const created = createTypedResource(
        db,
        "timeEntries",
        {
          ...body,
          duration: 0,
          isLogged: false,
          activeTimer: true,
          startedAt: nowIso,
        },
        options,
      );
      return { ok: true, data: created };
    }

    case "stop_timer": {
      let te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get();
      if (!te) {
        te = db
          .select()
          .from(timeEntries)
          .all()
          .find((t) => t.activeTimer && !t.isLogged);
      }
      if (!te) return { ok: false, error: "Active timer not found" };

      const startedMs = te.startedAt ? Date.parse(te.startedAt) : Date.now() - 60_000;
      const elapsed =
        body.duration !== undefined
          ? Math.round(num(body.duration))
          : Math.max(60, Math.round((Date.now() - startedMs) / 1000));
      const nextDuration = (te.duration && te.duration > 0 ? te.duration : 0) + elapsed;

      const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
      raw.is_logged = true;
      raw.duration = nextDuration;
      raw.timer = null;

      db.update(timeEntries)
        .set({
          duration: nextDuration,
          isLogged: true,
          activeTimer: false,
          note: body.note !== undefined ? str(body.note) : te.note,
          rawJson: raw,
        })
        .where(eq(timeEntries.sourceId, te.sourceId))
        .run();

      syncTimeEntryRetainer(db, te.sourceId);
      if (te.projectSourceId) recomputeProjectTotals(db, te.projectSourceId);
      return { ok: true, data: getResource(db, "timeEntries", te.sourceId) };
    }

    case "mark_billed": {
      const targetIds = Array.isArray(body.timeEntryIds ?? body.sourceIds)
        ? ((body.timeEntryIds ?? body.sourceIds) as unknown[]).map(String)
        : [sourceId];
      const touchedProjects = new Set<string>();

      for (const id of targetIds) {
        const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
        if (!te) continue;
        const raw = isRecord(te.rawJson) ? { ...te.rawJson, billed: true } : { billed: true };
        db.update(timeEntries)
          .set({ billed: true, rawJson: raw })
          .where(eq(timeEntries.sourceId, id))
          .run();
        if (te.projectSourceId) touchedProjects.add(te.projectSourceId);
      }
      for (const pid of touchedProjects) recomputeProjectTotals(db, pid);
      return { ok: true, data: getResource(db, "timeEntries", sourceId) };
    }

    case "mark_unbilled": {
      // Undo "Mark as Billed". Time billed on an invoice is released by removing it from the invoice.
      const ids = Array.isArray(body.timeEntryIds ?? body.sourceIds)
        ? ((body.timeEntryIds ?? body.sourceIds) as unknown[]).map(String)
        : [sourceId];
      const touched = new Set<string>();
      for (const id of ids) {
        const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
        if (!te || !te.billed) continue;
        const inv = te.invoiceSourceId
          ? db
              .select({ v: invoices.visibilityState })
              .from(invoices)
              .where(eq(invoices.sourceId, te.invoiceSourceId))
              .get()
          : undefined;
        if (inv && Number(inv.v ?? 0) !== 1) {
          return {
            ok: false,
            error: `Time entry ${id} is billed on invoice ${invoiceLabel(db, te.invoiceSourceId)}. Remove it from the invoice (or delete the invoice) instead.`,
          };
        }
        // Unbilling retainer time takes it off the retainer ("Apply to retainer" off).
        if (isRetainerTime(te)) detachTimeEntryFromRetainer(db, id);
        for (const pid of releaseTimeEntries(db, [id])) touched.add(pid);
      }
      for (const pid of touched) recomputeProjectTotals(db, pid);
      return { ok: true, data: getResource(db, "timeEntries", sourceId) };
    }

    case "generate_invoice": {
      // Retainers are invoiced by src/server/recurring/retainers.ts (the action op routes them there).
      if (resource === "retainers")
        return { ok: false, error: "Retainers are invoiced through the retainer action." };
      return generateInvoiceFromTime(db, resource, sourceId, body, today);
    }

    case "resolve_duplicate": {
      const exp = db.select().from(expenses).where(eq(expenses.sourceId, sourceId)).get();
      if (!exp) return { ok: false, error: "Expense not found" };
      const shouldArchive = Boolean(body.archive ?? body.resolution === "archive");
      const raw: Record<string, unknown> = isRecord(exp.rawJson)
        ? { ...exp.rawJson, isduplicate: false }
        : { isduplicate: false };
      if (shouldArchive) {
        raw.vis_state = 2;
      }
      db.update(expenses)
        .set({
          isDuplicate: false,
          visibilityState: shouldArchive ? 2 : (exp.visibilityState ?? 0),
          updatedAt: nowFb,
          rawJson: raw,
        })
        .where(eq(expenses.sourceId, sourceId))
        .run();

      return { ok: true, data: getResource(db, "expenses", sourceId) };
    }

    default:
      return {
        ok: true,
        data: getResource(db, resource, sourceId),
        message: `Executed ${resource}.${action}`,
      };
  }
}
