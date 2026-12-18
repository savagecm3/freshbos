import type { DatabaseClient } from "../../db/client";
import { allocateBillCash, billsOutstandingAsOf } from "./bill-tax";
import {
  appEvents,
  bankConnections,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  bills,
  billVendors,
  clients,
  creditNotes,
  estimates,
  expenses,
  expenseTaxes,
  invoiceLines,
  invoices,
  journalEntryAccounts,
  journalEntryDetails,
  journalEntrySubAccounts,
  manualJournalEntries,
  mileageTrips,
  onlinePaymentOrders,
  otherIncomes,
  payments,
  projects,
  recurringProfiles,
  retainers,
  serviceRates,
  services,
  tasks,
  taxes,
  taxPayments,
  timeEntries,
  users,
} from "../../db/schema";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import { addMoney, fromMinor, localDateTimeISO, toMinor } from "../../shared/business";
import { isBalanceSheetType, isCashLine, isCogsLine, loadLedgerLines } from "./ledger";
import { loadCategoriesAt, loadTaxRules } from "./account-mapping";
import { invoiceLineBasesMinor, loadTaxLines } from "./tax-lines";
import type { TaxLine } from "./tax-lines";
import type { LedgerLine } from "./ledger";
import {
  allocateInvoiceCash,
  expenseCost,
  invoiceIncome,
  loadRecoverableExpenseTaxMinor,
  receiptIncome,
} from "./income";
import { stepShareMinor, stepTaxPartsMinor } from "./cash-allocation";
import { getBusinessProfile } from "../settings-store";
import {
  AUDIT_RESOURCE_LABELS,
  AUDIT_ACTION_LABELS,
  describeAudit,
  readAudit,
} from "../../shared/audit-changes";
import { isRecord } from "../app-helpers";
import {
  creditRefunds,
  isOverpaymentCreditType,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";
import {
  invoicedValueByEntry,
  timeRateResolver,
  timeEntryValue,
  valueUnbilledTime,
} from "./time-rates";
import { fiscalMonthLabels, fiscalYearRange } from "../../shared/fiscal-year";
import { currencyDecimals, formatMinor } from "../../shared/money";
import { comparisonPeriod, mergeComparisonRows, parseCompareMode } from "./report-compare";
import { taxPaymentReportDate } from "./tax-payments";

export type ReportColumn = {
  key: string;
  label: string;
  num?: boolean;
  align?: "left" | "right" | "center";
};

export type ReportRow = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  indent?: boolean;
  indentLevel?: 0 | 1 | 2;
  clickable?: boolean;
  badgeCells?: boolean;
  icon?: "cogs" | "none";
  currencySuffix?: boolean;
  href?: string;
};

export type Report = {
  type: string;
  title: string;
  companyName?: string;
  subtitle?: string;
  dateRangeLabel?: string;
  accountingMethod?: "accrual" | "cash";
  currency: string;
  availableCurrencies?: string[];
  period: { start: string; end: string };
  /** Profit and Loss compared with an earlier period: that period. */
  comparePeriod?: { start: string; end: string; mode: string };
  columns: ReportColumn[];
  rows: ReportRow[];
  footnotes?: string[];
  summaryCards?: Array<{ label: string; value: string | number; isMoney?: boolean }>;
  generatedAt: string;
};

export type Params = {
  start?: string;
  end?: string;
  currency?: string;
  method?: string;
  /** Point-in-time reports: balances as of this date (same as `end`). */
  asOf?: string;
  /** Profit and Loss: compare with "previous-period" or "previous-year", side by side. */
  compare?: string;
};

/** Base currency plus every currency that appears in the business's own data. */
function listCurrenciesInUse(db: DatabaseClient, baseCurrency: string, selected: string): string[] {
  const set = new Set<string>([baseCurrency.toUpperCase(), selected.toUpperCase()]);
  const add = (rows: Array<{ currencyCode: string | null }>) => {
    for (const r of rows) if (r.currencyCode) set.add(r.currencyCode.toUpperCase());
  };
  add(db.selectDistinct({ currencyCode: invoices.currencyCode }).from(invoices).all());
  add(db.selectDistinct({ currencyCode: expenses.currencyCode }).from(expenses).all());
  add(db.selectDistinct({ currencyCode: payments.currencyCode }).from(payments).all());
  add(db.selectDistinct({ currencyCode: bills.currencyCode }).from(bills).all());
  add(
    db
      .selectDistinct({ currencyCode: journalEntryDetails.currencyCode })
      .from(journalEntryDetails)
      .all(),
  );
  return Array.from(set).filter(Boolean).sort();
}

const MONTH_SHORT = [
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

const n = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const cleaned = v.replaceAll(",", "").trim();
    const x = Number(cleaned);
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>)) {
    return n((v as Record<string, unknown>).amount);
  }
  return 0;
};

/** Memoize a loader so it runs at most once, and only if something asks for it. */
const lazy = <T>(load: () => T): (() => T) => {
  let loaded = false;
  let value: T;
  return () => {
    if (!loaded) {
      value = load();
      loaded = true;
    }
    return value;
  };
};

const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

/** Sum money values in integer minor units so totals never drift by a cent. */
const sumMoney = (values: Iterable<number>): number => {
  let minor = 0;
  for (const v of values) minor += toMinor(v);
  return fromMinor(minor);
};

const inRange = (date: string | null | undefined, start: string, end: string): boolean => {
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= start && d <= end;
};

/** Every report type runReport knows (a ":cash" / "--cash" suffix is also accepted). */
export const KNOWN_REPORT_TYPES: ReadonlySet<string> = new Set([
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
  "audit-log",
  "balance-sheet",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "cash-flow",
  "credit-balance",
  "expense-report",
  "general-ledger",
  "invoice-details",
  "item-sales",
  "journal-entry",
  "manual-journal-entry",
  "mileage",
  "online-payments",
  "payments-collected",
  "profit-loss",
  "profitability-details",
  "profitability-summary",
  "project-profitability",
  "recurring-revenue",
  "recurring-revenue-details",
  "retainer-summary",
  "revenue-by-client",
  "tax-payments",
  "tax-summary",
  "team-utilization",
  "time-entry",
  "time-entry-details",
  "trial-balance",
]);

/** The report type without a trailing accounting-method suffix (":cash", "--accrual", ...). */
export function baseReportType(rawType: string): string {
  return rawType.replace(/(:|--)(cash|accrual)$/, "");
}

/** True for a real calendar date written as YYYY-MM-DD (2026-02-30 is not). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Default report period: the current fiscal year (in the business timezone).
 * Point-in-time reports default to today instead of the end of the fiscal year.
 */
function defaultPeriod(
  params: Params,
  today: string,
  fiscalStartMonth = 1,
  asOfToday = false,
): { start: string; end: string } {
  const fyStart = fiscalYearStart(today, fiscalStartMonth);
  const fyEndYear = Number(fyStart.slice(0, 4)) + (fiscalStartMonth === 1 ? 0 : 1);
  const endMonth = fiscalStartMonth === 1 ? 12 : fiscalStartMonth - 1;
  const lastDay = new Date(Date.UTC(fyEndYear, endMonth, 0)).getUTCDate();
  const fyEnd = `${fyEndYear}-${String(endMonth).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  const start = params.start && params.start.trim() ? params.start.slice(0, 10) : fyStart;
  const end = params.end && params.end.trim() ? params.end.slice(0, 10) : asOfToday ? today : fyEnd;
  return { start, end };
}

/** Team members by user id, for naming who did something: their name, else their email. */
export function userNames(db: DatabaseClient): Map<string, string> {
  const names = new Map<string, string>();
  for (const u of db.select().from(users).all()) {
    const name = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
    names.set(u.sourceId, name || u.email || `User ${u.sourceId}`);
  }
  return names;
}

/**
 * Who performed an app event, taken from the event payload. Never a hardcoded person. A signed-in
 * member's id is looked up in `names`; an event without one was done by Freshbos itself (a webhook,
 * the scheduler, an import).
 */
export function eventActor(payload: unknown, names: Map<string, string> = new Map()): string {
  const p = (payload ?? {}) as Record<string, unknown>;
  const userId = typeof p.userSourceId === "string" ? p.userSourceId : null;
  if (userId) return names.get(userId) ?? `User ${userId}`;
  const user = (p.user ?? p.actor ?? null) as Record<string, unknown> | string | null;
  if (typeof user === "string" && user.trim()) return user.trim();
  if (user && typeof user === "object") {
    const name = [user.firstName, user.lastName]
      .filter((x) => typeof x === "string" && x)
      .join(" ");
    if (name) return name;
    if (typeof user.email === "string" && user.email) return user.email;
  }
  for (const k of ["actorName", "userName", "userEmail", "actorEmail"]) {
    if (typeof p[k] === "string" && (p[k] as string).trim()) return (p[k] as string).trim();
  }
  return "System";
}

/** First day of the fiscal year containing `date` (YYYY-MM-DD). */
function fiscalYearStart(date: string, startMonth: number): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const year = m >= startMonth ? y : y - 1;
  return `${year}-${String(startMonth).padStart(2, "0")}-01`;
}

/**
 * Ledger lines for a point-in-time statement (balance sheet, trial balance) as of `asOf`.
 * Balance-sheet accounts are cumulative from inception. Income and expense accounts
 * only include the current fiscal year; everything earlier is closed into a single
 * "Retained Earnings" equity line so the statement still balances.
 */
function pointInTimeLines(
  details: EnrichedJournalDetail[],
  asOf: string,
  fyStart: string,
  currency: string,
): EnrichedJournalDetail[] {
  const out: EnrichedJournalDetail[] = [];
  let priorEarningsMinor = 0;
  for (const d of details) {
    if (d.currencyCode !== currency || !d.userEnteredDate || d.userEnteredDate > asOf) continue;
    if (isBalanceSheetType(d.accountType)) {
      out.push(d);
    } else if (d.userEnteredDate >= fyStart) {
      out.push(d);
    } else {
      priorEarningsMinor += toMinor(d.creditAmount) - toMinor(d.debitAmount);
    }
  }
  if (priorEarningsMinor !== 0) {
    const amt = fromMinor(Math.abs(priorEarningsMinor));
    out.push({
      sourceId: "retained-earnings",
      entryId: "retained-earnings",
      accountSourceId: null,
      accountName: "Retained Earnings",
      accountNumber: "3900",
      accountType: "equity",
      subAccountSourceId: null,
      subAccountName: "Retained Earnings",
      subAccountNumber: "",
      userEnteredDate: fyStart,
      description: "Net income from prior fiscal years",
      detailType: "closing",
      debitAmount: priorEarningsMinor < 0 ? amt : 0,
      creditAmount: priorEarningsMinor > 0 ? amt : 0,
      currencyCode: currency,
      clientSourceId: null,
      invoiceSourceId: null,
      paymentSourceId: null,
      expenseSourceId: null,
    });
  }
  return out;
}

/** How many times a year a recurring frequency occurs ("m", "2w", "monthly", "quarterly", "y", ...). */
function occurrencesPerYear(freq: string | null | undefined): number {
  const f = (freq ?? "").trim().toLowerCase();
  if (!f) return 12;
  const named: Record<string, number> = {
    daily: 365,
    weekly: 52,
    biweekly: 26,
    "bi-weekly": 26,
    fortnightly: 26,
    semimonthly: 24,
    "semi-monthly": 24,
    monthly: 12,
    bimonthly: 6,
    "bi-monthly": 6,
    quarterly: 4,
    semiannually: 2,
    "semi-annually": 2,
    biannually: 2,
    yearly: 1,
    annually: 1,
    annual: 1,
  };
  if (named[f]) return named[f];
  const m = f.match(/^(\d*)\s*([dwmy])/);
  if (m) {
    const k = Number(m[1] || 1) || 1;
    const per = { d: 365, w: 52, m: 12, y: 1 }[m[2] as "d" | "w" | "m" | "y"];
    return per / k;
  }
  return 12;
}

function frequencyLabel(freq: string | null | undefined): string {
  const f = (freq ?? "").trim();
  const m = f.toLowerCase().match(/^(\d*)\s*([dwmy])$/);
  if (!m) return f || "—";
  const unit = { d: "day", w: "week", m: "month", y: "year" }[m[2] as "d" | "w" | "m" | "y"];
  const k = Number(m[1] || 1) || 1;
  return k === 1 ? `Every ${unit}` : `Every ${k} ${unit}s`;
}

function isDraftInvoice(i: { status: string | null; v3Status: string | null }): boolean {
  return /draft/i.test(i.v3Status ?? i.status ?? "");
}

/** Whole days from calendar date `a` to `b` (YYYY-MM-DD), independent of any timezone. */
function calendarDaysBetween(a: string, b: string): number {
  const utc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((utc(b) - utc(a)) / 86_400_000);
}

/** "Dec 31, 2026" in the business locale (falls back to English month names). */
function humanDate(iso: string, locale: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  try {
    return new Intl.DateTimeFormat(locale || "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(y, m - 1, d)));
  } catch {
    return `${MONTH_SHORT[m - 1] ?? ""} ${d}, ${y}`;
  }
}

/** Dates at or past these bounds mean "no limit" (the All Time preset sends 1900-01-01 to 9999-12-31). */
const OPEN_START = "1900-01-01";
const OPEN_END = "9999-12-31";

function formatRangeHuman(start: string, end: string, locale: string): string {
  const openStart = start <= OPEN_START;
  const openEnd = end >= OPEN_END;
  if (openStart && openEnd) return "All Time";
  if (openStart) return `Up to ${humanDate(end, locale)}`;
  if (openEnd) return `From ${humanDate(start, locale)}`;
  return `For ${humanDate(start, locale)} - ${humanDate(end, locale)}`;
}

/** Point-in-time reports: balances as of the end date (the start date is ignored). */
export const AS_OF_REPORTS = new Set([
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
]);

function formatAsOfHuman(asOf: string, locale: string): string {
  return `As of ${humanDate(asOf, locale)}`;
}

type MonthBucket = {
  key: string; // YYYY-MM
  label: string; // Jan, Feb, ... (or "Jan 25" if multi-year)
  year: number;
  month: number; // 1..12
};

function getMonthBuckets(start: string, end: string): MonthBucket[] | null {
  const [sy, sm] = start.split("-").map(Number);
  const [ey, em] = end.split("-").map(Number);
  if (!sy || !sm || !ey || !em) return null;
  const totalMonths = (ey - sy) * 12 + (em - sm) + 1;
  if (totalMonths < 2 || totalMonths > 12) return null;
  const multiYear = sy !== ey;
  const buckets: MonthBucket[] = [];
  let y = sy;
  let m = sm;
  for (let i = 0; i < totalMonths; i++) {
    const mm = String(m).padStart(2, "0");
    const shortName = MONTH_SHORT[m - 1] ?? mm;
    buckets.push({
      key: `${y}-${mm}`,
      label: multiYear ? `${shortName} ${String(y).slice(2)}` : shortName,
      year: y,
      month: m,
    });
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return buckets;
}

type EnrichedInvoice = {
  sourceId: string;
  clientSourceId: string | null;
  clientFallbackName?: string;
  invoiceNumber: string | null;
  status: string | null;
  v3Status: string | null;
  currencyCode: string;
  amount: number;
  paidAmount: number;
  outstanding: number;
  taxTotal: number;
  netAmount: number;
  createDate: string | null;
  dueDate: string | null;
  datePaid: string | null;
  poNumber: string | null;
  description: string | null;
  visibilityState: number;
};

type EnrichedInvoiceLine = {
  invoiceSourceId: string;
  sourceId: string;
  name: string;
  description: string;
  quantity: number;
  unitCostAmount: number;
  /** Line subtotal before the invoice discount. */
  amount: number;
  /** Line subtotal after its share of the invoice discount (what tax and income are based on). */
  discountedAmount: number;
  currencyCode: string;
  taxName1: string | null;
  taxRate1: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2: string | null;
  taxAmount2: number;
};

type EnrichedPayment = {
  sourceId: string;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  clientSourceId: string | null;
  clientFallbackName?: string;
  type: string;
  note: string | null;
  currencyCode: string;
  amount: number;
  date: string;
  fromCredit: boolean;
  /** The credit a payment from credit was taken from, when known. */
  creditNoteSourceId: string | null;
  visibilityState: number;
};

type EnrichedJournalDetail = LedgerLine;

/** Loads all invoices & invoice lines from the app's own tables. */
function loadEnrichedInvoicesAndLines(
  db: DatabaseClient,
  baseCurrency: string,
): {
  invoices: EnrichedInvoice[];
  lines: EnrichedInvoiceLine[];
} {
  const dbInvs = db.select().from(invoices).all();
  const dbLines = db.select().from(invoiceLines).all();

  const linesByInv = new Map<string, EnrichedInvoiceLine[]>();
  const allLines: EnrichedInvoiceLine[] = [];
  /** Each line's raw JSON, which marks a late fee or an import adjustment line. */
  const rawByLine = new Map<EnrichedInvoiceLine, unknown>();

  for (const l of dbLines) {
    const el: EnrichedInvoiceLine = {
      invoiceSourceId: l.invoiceSourceId,
      sourceId: l.sourceId ?? String(l.id),
      name: l.name ?? "",
      description: l.description ?? "",
      quantity: n(l.quantity),
      unitCostAmount: n(l.unitCostAmount),
      amount: n(l.amount),
      discountedAmount: n(l.amount),
      currencyCode: (l.currencyCode || baseCurrency).toUpperCase(),
      taxName1: l.taxName1 || null,
      taxRate1: l.taxRate1 || null,
      taxAmount1: n(l.taxAmount1),
      taxName2: l.taxName2 || null,
      taxRate2: l.taxRate2 || null,
      taxAmount2: n(l.taxAmount2),
    };
    allLines.push(el);
    rawByLine.set(el, l.rawJson);
    const list = linesByInv.get(el.invoiceSourceId) ?? [];
    list.push(el);
    linesByInv.set(el.invoiceSourceId, list);
  }

  const invMap = new Map<string, EnrichedInvoice>();
  for (const i of dbInvs) {
    const invLines = linesByInv.get(i.sourceId) ?? [];
    const lineTaxSum = sumMoney(invLines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
    const amt = n(i.amount);
    // Each line's base after the invoice discount, allocated exactly as the invoice did, so line
    // figures (taxable sales, Item Sales) add up to the income on the P&L.
    const bases = invoiceLineBasesMinor(
      amt,
      invLines.map((l) => ({ ...l, rawJson: rawByLine.get(l) })),
    );
    invLines.forEach((l, idx) => (l.discountedAmount = fromMinor(bases[idx])));
    const out = n(i.outstanding);
    const paid =
      i.paidAmount !== null && i.paidAmount !== undefined
        ? n(i.paidAmount)
        : Math.max(0, addMoney(amt, -out));
    invMap.set(i.sourceId, {
      sourceId: i.sourceId,
      clientSourceId: i.clientSourceId,
      clientFallbackName:
        i.organization || [i.firstName, i.lastName].filter(Boolean).join(" ") || undefined,
      invoiceNumber: i.invoiceNumber,
      status: i.status,
      v3Status: i.v3Status ?? i.displayStatus ?? i.status,
      currencyCode: (i.currencyCode || baseCurrency).toUpperCase(),
      amount: amt,
      paidAmount: paid,
      outstanding: out,
      taxTotal: lineTaxSum,
      netAmount: addMoney(amt, -lineTaxSum),
      createDate: i.createDate,
      dueDate: i.dueDate,
      datePaid: i.datePaid,
      poNumber: i.poNumber,
      description: i.description,
      visibilityState: i.visibilityState ?? 0,
    });
  }

  return {
    invoices: Array.from(invMap.values()),
    lines: allLines,
  };
}

/** Loads all (non-deleted) payments from the app's own tables. */
function loadEnrichedPayments(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  baseCurrency: string,
): EnrichedPayment[] {
  const dbPays = db.select().from(payments).all();
  const invById = new Map(enrichedInvoices.map((i) => [i.sourceId, i]));
  const result: EnrichedPayment[] = [];

  for (const p of dbPays) {
    if (p.visibilityState === 1) continue;
    const inv = p.invoiceSourceId ? invById.get(p.invoiceSourceId) : undefined;
    const cur = (p.currencyCode || inv?.currencyCode || baseCurrency).toUpperCase();
    const amt = n(p.amount);
    const dt = (p.date ?? "").slice(0, 10);
    result.push({
      sourceId: p.sourceId,
      invoiceSourceId: p.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      clientSourceId: p.clientSourceId ?? inv?.clientSourceId ?? null,
      clientFallbackName: inv?.clientFallbackName,
      type: p.type || p.gateway || "Payment",
      note: p.note,
      currencyCode: cur,
      amount: amt,
      date: dt,
      fromCredit: Boolean(p.fromCredit || p.creditNoteSourceId),
      creditNoteSourceId: p.creditNoteSourceId ?? null,
      visibilityState: p.visibilityState ?? 0,
    });
  }

  return result;
}

/** All ledger lines: stored journal lines plus balanced lines derived from the app's own transactions. */
function loadEnrichedJournalDetails(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  enrichedPayments: EnrichedPayment[],
  invoiceLinesForLedger: EnrichedInvoiceLine[],
  baseCurrency: string,
): EnrichedJournalDetail[] {
  return loadLedgerLines(db, {
    baseCurrency,
    expenseTaxRecoverable: loadReportBusinessInfo(db).expenseTaxRecoverable,
    invoices: enrichedInvoices,
    invoiceLines: invoiceLinesForLedger,
    payments: enrichedPayments,
  });
}

/** Sales tax payments in a currency that count in a report period (see taxPaymentReportDate). */
function taxPaymentsForPeriod(db: DatabaseClient, currency: string, start: string, end: string) {
  return db
    .select()
    .from(taxPayments)
    .all()
    .filter(
      (tp) =>
        tp.currencyCode.toUpperCase() === currency && inRange(taxPaymentReportDate(tp), start, end),
    );
}

export type UnbilledTimeSummary = {
  totalSeconds: number;
  totalHours: number;
  billableAmount: number;
  /** Unbilled seconds with no rate under the project's billing method; not valued in billableAmount. */
  unratedSeconds: number;
  entriesCount: number;
};

/**
 * Unbilled, billable time (optionally in one calendar year), valued with the shared rate rule
 * (src/shared/time-rates.ts), exactly as generate_invoice would bill it: hourly entries at
 * hours x rate, and each flat-rate project that has unbilled time and was never billed at its
 * fixed price, once.
 */
export function summarizeUnbilledTime(
  db: DatabaseClient,
  options: {
    year?: number;
    allowClient?: ((clientSourceId: string | null) => boolean) | null;
  } = {},
): UnbilledTimeSummary {
  const info = loadReportBusinessInfo(db);
  // `year` is a fiscal year (the year it starts in).
  const range = options.year ? fiscalYearRange(options.year, info.fiscalYearStartMonth) : null;
  const allow = options.allowClient;
  const projectClient = allow
    ? new Map(
        db
          .select()
          .from(projects)
          .all()
          .map((p) => [p.sourceId, p.clientSourceId]),
      )
    : null;
  const { total } = valueUnbilledTime(db, (te) => {
    if (allow) {
      const client =
        te.clientSourceId ||
        (te.projectSourceId ? (projectClient!.get(te.projectSourceId) ?? null) : null);
      if (!allow(client)) return false;
    }
    if (!range) return true;
    const date = (te.localStartedAt || te.startedAt || "").slice(0, 10);
    return date >= range.start && date <= range.end;
  });
  return {
    totalSeconds: total.seconds,
    totalHours: round2(total.seconds / 3600),
    billableAmount: total.amount,
    unratedSeconds: total.unratedSeconds,
    entriesCount: total.entries,
  };
}

export type MonthlyProfitLoss = {
  month: string;
  label: string;
  incomeBilled: number;
  cashCollected: number;
  /** Accrual-basis expenses (including cost of goods sold). */
  expenses: number;
  /** Cash-basis expenses (bills count when paid). */
  cashExpenses: number;
  netProfit: number;
  cashNetProfit: number;
};

/** Twelve months of profit and loss for a fiscal year (the year it starts in), straight from the Profit and Loss report. */
export function monthlyProfitLoss(
  db: DatabaseClient,
  year: number,
  currency: string,
): MonthlyProfitLoss[] {
  const startMonth = loadReportBusinessInfo(db).fiscalYearStartMonth;
  const range = { ...fiscalYearRange(year, startMonth), currency };
  const pick = (method: "accrual" | "cash") => {
    const r = runReport(db, "profit-loss", { ...range, method });
    const row = (pred: (x: ReportRow) => boolean) =>
      r.rows
        .find(pred)
        ?.cells.slice(0, 12)
        .map((c) => n(c)) ?? new Array(12).fill(0);
    const income = row((x) => x.label === "Total Income");
    const cogs = row((x) => x.label === "Cost of Goods Sold");
    const exp = row((x) => x.label === "Total Expenses");
    const net = row((x) => x.kind === "total");
    return { income, expenses: exp.map((v, i) => addMoney(v, cogs[i])), net };
  };
  const accrual = pick("accrual");
  const cash = pick("cash");
  return fiscalMonthLabels(startMonth).map((label, i) => ({
    month: `${startMonth - 1 + i >= 12 ? year + 1 : year}-${String(((startMonth - 1 + i) % 12) + 1).padStart(2, "0")}`,
    label,
    incomeBilled: accrual.income[i],
    cashCollected: cash.income[i],
    expenses: accrual.expenses[i],
    cashExpenses: cash.expenses[i],
    netProfit: accrual.net[i],
    cashNetProfit: cash.net[i],
  }));
}

/**
 * Reports that sum the whole business's books (or its team), which can't be narrowed to some
 * clients. Members whose Client Access hides clients can't run them; the client reports (revenue,
 * invoices, payments, aging, credits, items, time, profitability, retainers, recurring revenue)
 * count only the clients they see.
 */
export const BUSINESS_WIDE_REPORTS: ReadonlySet<string> = new Set([
  "account-balances",
  "accounts-payable-aging",
  "audit-log",
  "balance-sheet",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "cash-flow",
  "general-ledger",
  "journal-entry",
  "manual-journal-entry",
  "profit-loss",
  "tax-summary",
  "team-utilization",
  "trial-balance",
]);

export type ReportOptions = {
  /** Client Access: only rows of clients this allows are counted (rows with no client pass). */
  allowClient?: ((clientSourceId: string | null) => boolean) | null;
};

export function runReport(
  db: DatabaseClient,
  rawType: string,
  params: Params = {},
  options: ReportOptions = {},
): Report {
  // Parse optional method encoded in type or currency (so GET /api/reports/:type?currency=USD:cash works seamlessly)
  let type = rawType;
  let methodParam = params.method?.toLowerCase();
  if (type.endsWith(":cash") || type.endsWith("--cash")) {
    type = type.replace(/(:cash|--cash)$/, "");
    methodParam = "cash";
  } else if (type.endsWith(":accrual") || type.endsWith("--accrual")) {
    type = type.replace(/(:accrual|--accrual)$/, "");
    methodParam = "accrual";
  }

  const business = loadReportBusinessInfo(db);
  const baseCurrency = business.baseCurrency;
  let rawCurrency = (params.currency ?? "").trim();
  if (rawCurrency.includes(":")) {
    const [curPart, methPart] = rawCurrency.split(":");
    rawCurrency = curPart ?? "";
    if (methPart) methodParam = methPart.toLowerCase();
  }
  const currency = (rawCurrency || baseCurrency).toUpperCase();
  const accountingMethod: "accrual" | "cash" =
    methodParam === "cash" || methodParam === "collected" ? "cash" : "accrual";

  // Point-in-time reports accept `asOf` (alias for `end`) and are labelled "As of".
  if (params.asOf && !params.end) params = { ...params, end: params.asOf };
  const period = defaultPeriod(
    params,
    businessToday(business),
    business.fiscalYearStartMonth,
    AS_OF_REPORTS.has(type),
  );
  const locale = getBusinessProfile(db).locale;
  const dateRangeLabel = AS_OF_REPORTS.has(type)
    ? formatAsOfHuman(period.end, locale)
    : formatRangeHuman(period.start, period.end, locale);
  const base = {
    type,
    companyName: business.companyName,
    currency,
    availableCurrencies: listCurrenciesInUse(db, baseCurrency, currency),
    accountingMethod,
    period,
    dateRangeLabel,
    generatedAt: new Date().toISOString(),
  };

  // Shared data is loaded lazily, only by the reports that need it, and at most once
  // per request (a Chart of Accounts or ledger report never loads every invoice).
  const allowClient = options.allowClient ?? null;
  if (allowClient && BUSINESS_WIDE_REPORTS.has(baseReportType(type))) {
    throw Object.assign(
      new Error("This report covers every client, and your client access is limited"),
      { status: 403 },
    );
  }
  /** Rows of clients the member may see (all rows without Client Access). */
  const visible = <T extends { clientSourceId?: string | null }>(rows: T[]): T[] =>
    allowClient ? rows.filter((r) => allowClient(r.clientSourceId ?? null)) : rows;
  const getClients = lazy(() =>
    db
      .select()
      .from(clients)
      .all()
      .filter((c) => !allowClient || allowClient(c.sourceId)),
  );
  const getClientById = lazy(() => new Map(getClients().map((c) => [c.sourceId, c])));
  const clientName = (id: string | null | undefined, fallback?: string): string => {
    if (id) {
      const c = getClientById().get(id);
      if (c) {
        return (
          c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          fallback ||
          "—"
        );
      }
    }
    return fallback || "—";
  };

  const getInvoiceData = lazy(() => {
    const data = loadEnrichedInvoicesAndLines(db, baseCurrency);
    if (!allowClient) return data;
    const invs = visible(data.invoices);
    const ids = new Set(invs.map((i) => i.sourceId));
    return { invoices: invs, lines: data.lines.filter((l) => ids.has(l.invoiceSourceId)) };
  });
  const getPayments = lazy(() =>
    visible(loadEnrichedPayments(db, getInvoiceData().invoices, baseCurrency)),
  );
  const getCreditRows = lazy(() =>
    db
      .select()
      .from(creditNotes)
      .all()
      .filter((cn) => cn.visibilityState !== 1),
  );
  /**
   * Overpayment credits: cash received beyond an invoice's total, held as client credit (a
   * liability, #68). That cash isn't income until the credit pays an invoice.
   */
  const getOverpaymentCreditIds = lazy(
    () =>
      new Set(
        getCreditRows()
          .filter((cn) => isOverpaymentCreditType(cn.creditType))
          .map((cn) => cn.sourceId),
      ),
  );
  /**
   * Cash basis: does this payment count as money received for its invoice? A cash payment does.
   * A payment from an overpayment credit does too: that cash was held as a liability when it came
   * in, and becomes income when it pays this invoice. A payment from a credit note isn't cash.
   */
  const paidInCash = (p: EnrichedPayment): boolean =>
    !p.fromCredit ||
    (p.creditNoteSourceId !== null && getOverpaymentCreditIds().has(p.creditNoteSourceId));
  /**
   * Cash-basis refunds of credit notes (negative receipts): money paid back on a sale. Refunds of
   * overpayment credits only settle the Client Credits liability, so they aren't here.
   */
  const getCreditRefunds = lazy(() =>
    getCreditRows()
      .filter((cn) => !isOverpaymentCreditType(cn.creditType))
      .flatMap((cn) =>
        creditRefunds(cn.rawJson).map((r) => ({
          id: `refund:${cn.sourceId}:${r.id}`,
          invoiceSourceId: null,
          currencyCode: (cn.currencyCode || baseCurrency).toUpperCase(),
          date: r.date.slice(0, 10),
          amount: -n(r.amount),
        })),
      ),
  );
  /**
   * Cash-basis split of every payment into income and sales tax (#172), allocated in whole cents
   * over each invoice's payments in date order, up to the invoice's total: anything paid beyond it
   * is an overpayment (client credit), not income or tax. Payments from credit take their place in
   * the order (they settle part of the invoice); `paidInCash` says which ones the reports count.
   */
  const getInvoiceCash = lazy(() =>
    allocateInvoiceCash(new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i])), [
      ...getPayments().map((p) => ({
        id: p.sourceId,
        invoiceSourceId: p.invoiceSourceId,
        date: p.date,
        amount: p.amount,
      })),
      ...getCreditRefunds(),
    ]),
  );
  /** Projects the member may see, and the client of a time entry (its own, else its project's). */
  const getProjects = lazy(() => visible(db.select().from(projects).all()));
  const entryVisible = (() => {
    let projectClient: Map<string, string | null> | null = null;
    return (t: { clientSourceId: string | null; projectSourceId: string | null }): boolean => {
      if (!allowClient) return true;
      if (t.clientSourceId) return allowClient(t.clientSourceId);
      projectClient ??= new Map(
        db
          .select()
          .from(projects)
          .all()
          .map((p) => [p.sourceId, p.clientSourceId]),
      );
      return allowClient(t.projectSourceId ? (projectClient.get(t.projectSourceId) ?? null) : null);
    };
  })();

  switch (type) {
    case "profit-loss": {
      const compareMode = parseCompareMode(params.compare);
      if (compareMode) {
        const single = { ...params, compare: undefined, currency, method: accountingMethod };
        const current = runReport(db, "profit-loss", { ...single, ...period });
        const open = period.start <= OPEN_START || period.end >= OPEN_END;
        if (open) {
          return {
            ...current,
            footnotes: [
              ...(current.footnotes ?? []),
              "A period with no start or no end date can't be compared with an earlier period.",
            ],
          };
        }
        const prevPeriod = comparisonPeriod(period.start, period.end, compareMode);
        const previous = runReport(db, "profit-loss", { ...single, ...prevPeriod });
        const prevLabel = formatRangeHuman(prevPeriod.start, prevPeriod.end, locale).replace(
          /^For /,
          "",
        );
        const curLabel = formatRangeHuman(period.start, period.end, locale).replace(/^For /, "");
        const netCard = (r: Report) =>
          n(r.summaryCards?.find((c) => c.label.startsWith("Net Profit"))?.value);
        return {
          ...current,
          comparePeriod: { ...prevPeriod, mode: compareMode },
          subtitle: `${current.subtitle} · Compared with ${compareMode === "previous-year" ? "the previous year" : "the previous period"}`,
          columns: [
            { key: "label", label: "" },
            { key: "current", label: curLabel, num: true },
            { key: "previous", label: prevLabel, num: true },
            { key: "change", label: "Change", num: true },
            { key: "changePercent", label: "% Change", align: "right" },
          ],
          rows: mergeComparisonRows(current.rows, previous.rows),
          summaryCards: [
            ...(current.summaryCards ?? []),
            {
              label: "Net Profit Change",
              value: addMoney(netCard(current), -netCard(previous)),
              isMoney: true,
            },
          ],
          footnotes: [
            ...(current.footnotes ?? []),
            `Compared with ${prevLabel}${compareMode === "previous-year" ? " (the same dates a year earlier)" : " (the period of the same length just before)"}. % Change is the change as a share of the earlier period.`,
          ],
        };
      }
      const isCash = accountingMethod === "cash";
      const monthBuckets = getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;

      // Strictly filter by currencyCode === currency and visibilityState !== 1
      const periodInvoices = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          i.currencyCode === currency &&
          inRange(i.createDate, period.start, period.end),
      );
      // A payment from a credit note is not cash received, so the cash basis leaves it out; one
      // from an overpayment credit counts (see paidInCash).
      const periodPayments = getPayments().filter(
        (p) =>
          p.visibilityState !== 1 &&
          paidInCash(p) &&
          p.currencyCode === currency &&
          inRange(p.date, period.start, period.end),
      );

      // Categories as they were on each expense's date: a locked period keeps its settings (#170).
      const categoriesAt = loadCategoriesAt(db);
      const periodExpenses = db
        .select()
        .from(expenses)
        .all()
        .filter(
          (e) =>
            e.visibilityState !== 1 &&
            (e.currencyCode || baseCurrency).toUpperCase() === currency &&
            inRange(e.date, period.start, period.end),
        );

      const expenseTaxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
      const costOf = (e: (typeof periodExpenses)[number]): number =>
        expenseCost(n(e.amount), expenseTaxMinor.get(e.sourceId) ?? 0);
      const invoiceById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));

      const isExpenseCogs = (e: (typeof periodExpenses)[number]): boolean => {
        if (e.isCogs) return true;
        const cat = e.categorySourceId ? categoriesAt(e.date).get(e.categorySourceId) : undefined;
        return Boolean(cat?.isCogs);
      };

      const cogsExpenses = periodExpenses.filter((e) => isExpenseCogs(e));
      const opExpenses = periodExpenses.filter((e) => !isExpenseCogs(e));

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const ym = dateStr.slice(0, 7);
        return monthBuckets.findIndex((b) => b.key === ym);
      };

      const makeSeries = (): number[] => new Array(colCount).fill(0);
      const salesMonthly = makeSeries();
      const cogsMonthly = makeSeries();

      let totalSales = 0;
      if (isCash) {
        for (const p of periodPayments) {
          const amt = receiptIncome(getInvoiceCash().byEntry, p.sourceId, p.amount);
          totalSales = addMoney(totalSales, amt);
          const idx = bucketIndex(p.date);
          if (idx >= 0) salesMonthly[idx] = addMoney(salesMonthly[idx], amt);
        }
      } else {
        for (const inv of periodInvoices) {
          const amt = invoiceIncome(inv);
          totalSales = addMoney(totalSales, amt);
          const idx = bucketIndex(inv.createDate);
          if (idx >= 0) salesMonthly[idx] = addMoney(salesMonthly[idx], amt);
        }
      }

      // Everything else that reaches an income or expense account in the ledger: credit
      // notes, other income, bills and manual journal entries. Invoice, payment and expense
      // lines are left out here because they are counted above from their own tables. This
      // keeps net profit equal to Current Year Earnings on the balance sheet.
      // Cash basis: bills count when paid (bill payments) and credit notes are not cash.
      type ExtraLine = {
        kind: "income" | "expense" | "cogs";
        group: string;
        child?: string;
        date: string;
        amount: number;
      };
      const extraLines: ExtraLine[] = [];
      for (const d of loadEnrichedJournalDetails(
        db,
        getInvoiceData().invoices,
        getPayments(),
        getInvoiceData().lines,
        baseCurrency,
      )) {
        if (d.currencyCode !== currency || !inRange(d.userEnteredDate, period.start, period.end))
          continue;
        if (d.accountType !== "income" && d.accountType !== "expense") continue;
        if (d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId) continue;
        if (isCash && (d.detailType === "bill" || d.detailType === "credit-note")) continue;
        if (d.accountType === "income") {
          const isCredit = d.detailType === "credit-note";
          extraLines.push({
            kind: "income",
            group: isCredit ? "Credit Notes" : d.accountName,
            date: d.userEnteredDate,
            amount: addMoney(d.creditAmount, -d.debitAmount),
          });
        } else {
          const isBill = d.detailType === "bill";
          extraLines.push({
            kind: isCogsLine(d) ? "cogs" : "expense",
            group: isBill ? "Bills" : d.accountName,
            child:
              !isBill && d.subAccountName && d.subAccountName !== d.accountName
                ? d.subAccountName
                : undefined,
            date: d.userEnteredDate,
            amount: addMoney(d.debitAmount, -d.creditAmount),
          });
        }
      }
      if (isCash) {
        // A bill's recoverable tax isn't a cost (#160): each payment counts its share of the
        // bill's cost before tax, allocated in whole cents over the bill's payments (#172).
        const billCash = allocateBillCash(db, loadTaxRules(db, business.expenseTaxRecoverable));
        for (const bp of db.select().from(billPayments).all()) {
          if (
            bp.visibilityState === 1 ||
            (bp.currencyCode || baseCurrency).toUpperCase() !== currency
          )
            continue;
          if (!inRange(bp.date, period.start, period.end)) continue;
          const step = billCash.byPayment.get(bp.sourceId);
          extraLines.push({
            kind: "expense",
            group: "Bills",
            date: (bp.date ?? "").slice(0, 10),
            amount: step ? fromMinor(step.netMinor) : n(bp.amount),
          });
        }
      }

      const creditNotesMonthly = makeSeries();
      let totalCreditNotes = 0;
      const otherIncomeGroups = new Map<string, { monthly: number[]; total: number }>();
      for (const x of extraLines.filter((l) => l.kind === "income")) {
        const idx = bucketIndex(x.date);
        if (x.group === "Credit Notes") {
          totalCreditNotes = addMoney(totalCreditNotes, x.amount);
          if (idx >= 0) creditNotesMonthly[idx] = addMoney(creditNotesMonthly[idx], x.amount);
        } else {
          const g = otherIncomeGroups.get(x.group) ?? { monthly: makeSeries(), total: 0 };
          g.total = addMoney(g.total, x.amount);
          if (idx >= 0) g.monthly[idx] = addMoney(g.monthly[idx], x.amount);
          otherIncomeGroups.set(x.group, g);
        }
      }
      // Cash basis: money paid back to a client from a credit note (a refund) is income given back,
      // counted when paid. A refund of an overpayment credit only settles the Client Credits
      // liability, as it does on the accrual basis, so it isn't income.
      const refundsMonthly = makeSeries();
      let totalRefunds = 0;
      if (isCash) {
        for (const r of getCreditRefunds()) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          const amt = receiptIncome(getInvoiceCash().byEntry, r.id, r.amount);
          totalRefunds = addMoney(totalRefunds, amt);
          const idx = bucketIndex(r.date);
          if (idx >= 0) refundsMonthly[idx] = addMoney(refundsMonthly[idx], amt);
        }
      }

      const salesOnlyMonthly = [...salesMonthly];
      const invoiceTotal = totalSales;
      totalSales = addMoney(totalSales, totalCreditNotes, totalRefunds);
      for (let i = 0; i < colCount; i++)
        salesOnlyMonthly[i] = addMoney(
          salesOnlyMonthly[i],
          creditNotesMonthly[i],
          refundsMonthly[i],
        );
      const incomeMonthly = [...salesOnlyMonthly];
      let totalIncome = totalSales;
      for (const g of otherIncomeGroups.values()) {
        totalIncome = addMoney(totalIncome, g.total);
        for (let i = 0; i < colCount; i++)
          incomeMonthly[i] = addMoney(incomeMonthly[i], g.monthly[i]);
      }

      let totalCogs = 0;
      for (const e of cogsExpenses) {
        const amt = costOf(e);
        totalCogs = addMoney(totalCogs, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], amt);
      }
      for (const x of extraLines.filter((l) => l.kind === "cogs")) {
        totalCogs = addMoney(totalCogs, x.amount);
        const idx = bucketIndex(x.date);
        if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], x.amount);
      }

      const grossProfitMonthly = incomeMonthly.map((inc, i) => addMoney(inc, -cogsMonthly[i]));
      const totalGrossProfit = addMoney(totalIncome, -totalCogs);

      const fmtMarginPct = (inc: number, cogs: number): string => {
        if (inc <= 0) return "0%";
        const pct = Math.round(((inc - cogs) / inc) * 100);
        return `${pct}%`;
      };
      const grossMarginMonthly = incomeMonthly.map((inc, i) => fmtMarginPct(inc, cogsMonthly[i]));
      const totalGrossMargin = fmtMarginPct(totalIncome, totalCogs);

      // Build hierarchical Expense Categories
      type CatNode = {
        id: string;
        name: string;
        monthly: number[];
        total: number;
        children: Map<string, { id: string; name: string; monthly: number[]; total: number }>;
      };
      const parentGroups = new Map<string, CatNode>();
      const expMonthlyTotal = makeSeries();
      let totalExpenses = 0;

      for (const e of opExpenses) {
        const amt = costOf(e);
        totalExpenses = addMoney(totalExpenses, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) expMonthlyTotal[idx] = addMoney(expMonthlyTotal[idx], amt);

        const catById = categoriesAt(e.date);
        const cat = e.categorySourceId ? catById.get(e.categorySourceId) : undefined;
        const parentCat =
          cat?.parentSourceId && catById.has(cat.parentSourceId)
            ? catById.get(cat.parentSourceId)!
            : cat;
        const parentId = parentCat?.sourceId ?? "uncategorized";
        const parentName = parentCat?.category ?? "Uncategorized Expenses";

        let group = parentGroups.get(parentId);
        if (!group) {
          group = {
            id: parentId,
            name: parentName,
            monthly: makeSeries(),
            total: 0,
            children: new Map(),
          };
          parentGroups.set(parentId, group);
        }
        group.total = addMoney(group.total, amt);
        if (idx >= 0) group.monthly[idx] = addMoney(group.monthly[idx], amt);

        if (cat && parentCat && cat.sourceId !== parentCat.sourceId) {
          let child = group.children.get(cat.sourceId);
          if (!child) {
            child = {
              id: cat.sourceId,
              name: cat.category ?? "Subcategory",
              monthly: makeSeries(),
              total: 0,
            };
            group.children.set(cat.sourceId, child);
          }
          child.total = addMoney(child.total, amt);
          if (idx >= 0) child.monthly[idx] = addMoney(child.monthly[idx], amt);
        }
      }

      for (const x of extraLines.filter((l) => l.kind === "expense")) {
        totalExpenses = addMoney(totalExpenses, x.amount);
        const idx = bucketIndex(x.date);
        if (idx >= 0) expMonthlyTotal[idx] = addMoney(expMonthlyTotal[idx], x.amount);
        const parentId = `ledger:${x.group}`;
        let group = parentGroups.get(parentId);
        if (!group) {
          group = {
            id: parentId,
            name: x.group,
            monthly: makeSeries(),
            total: 0,
            children: new Map(),
          };
          parentGroups.set(parentId, group);
        }
        group.total = addMoney(group.total, x.amount);
        if (idx >= 0) group.monthly[idx] = addMoney(group.monthly[idx], x.amount);
        if (x.child) {
          let child = group.children.get(x.child);
          if (!child) {
            child = { id: x.child, name: x.child, monthly: makeSeries(), total: 0 };
            group.children.set(x.child, child);
          }
          child.total = addMoney(child.total, x.amount);
          if (idx >= 0) child.monthly[idx] = addMoney(child.monthly[idx], x.amount);
        }
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(round2), round2(tot)] : [round2(tot)];

      const expRows: ReportRow[] = [];
      const sortedParents = Array.from(parentGroups.values()).sort((a, b) =>
        a.name.localeCompare(b.name),
      );

      if (sortedParents.length === 0) {
        expRows.push({
          label: "Expenses",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      } else {
        for (const pGroup of sortedParents) {
          expRows.push({
            label: pGroup.name,
            cells: cellsFor(pGroup.monthly, pGroup.total),
            kind: "line",
            indent: true,
            indentLevel: 1,
            clickable: pGroup.children.size === 0,
          });
          const childrenSorted = Array.from(pGroup.children.values()).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
          for (const ch of childrenSorted) {
            expRows.push({
              label: ch.name,
              cells: cellsFor(ch.monthly, ch.total),
              kind: "line",
              indent: true,
              indentLevel: 2,
              clickable: true,
            });
          }
        }
      }

      const netProfitMonthly = grossProfitMonthly.map((gp, i) => addMoney(gp, -expMonthlyTotal[i]));
      const totalNetProfit = addMoney(totalGrossProfit, -totalExpenses);

      const columns: ReportColumn[] = [
        { key: "label", label: "" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "total", label: "Total", num: true },
      ];

      const sectionBlankCells: Array<string | number> = new Array(columns.length - 1).fill("");

      const rows: ReportRow[] = [
        {
          label: isCash ? "Income (Collected)*" : "Income (Billed)*",
          cells: sectionBlankCells,
          kind: "section",
        },
        {
          label: "Sales",
          cells: cellsFor(salesOnlyMonthly, totalSales),
          kind: "line",
          indent: true,
          indentLevel: 1,
        },
        {
          label: isCash ? "Payments" : "Invoice",
          cells: cellsFor(salesMonthly, invoiceTotal),
          kind: "line",
          indent: true,
          indentLevel: 2,
          clickable: true,
          href: isCash ? "/payments" : "/invoices",
        },
        ...(totalCreditNotes !== 0
          ? [
              {
                label: "Credit Notes",
                cells: cellsFor(creditNotesMonthly, totalCreditNotes),
                kind: "line" as const,
                indent: true,
                indentLevel: 2 as const,
              },
            ]
          : []),
        ...(totalRefunds !== 0
          ? [
              {
                label: "Credit Refunds",
                cells: cellsFor(refundsMonthly, totalRefunds),
                kind: "line" as const,
                indent: true,
                indentLevel: 2 as const,
              },
            ]
          : []),
        ...Array.from(otherIncomeGroups.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([label, g]) => ({
            label,
            cells: cellsFor(g.monthly, g.total),
            kind: "line" as const,
            indent: true,
            indentLevel: 1 as const,
          })),
        {
          label: "Total Income",
          cells: cellsFor(incomeMonthly, totalIncome),
          kind: "subtotal",
        },
        {
          label: "Cost of Goods Sold",
          cells: cellsFor(cogsMonthly, totalCogs),
          kind: "line",
          indent: true,
          indentLevel: 1,
          icon: "cogs",
        },
        {
          label: "Gross Profit",
          cells: cellsFor(grossProfitMonthly, totalGrossProfit),
          kind: "subtotal",
        },
        {
          label: "Gross Margin",
          cells: monthBuckets ? [...grossMarginMonthly, totalGrossMargin] : [totalGrossMargin],
          kind: "subtotal",
          badgeCells: true,
        },
        {
          label: "Less Expenses",
          cells: sectionBlankCells,
          kind: "section",
        },
        ...expRows,
        {
          label: "Total Expenses",
          cells: cellsFor(expMonthlyTotal, totalExpenses),
          kind: "subtotal",
        },
        {
          label: `Net Profit (${currency})`,
          cells: cellsFor(netProfitMonthly, totalNetProfit),
          kind: "total",
          currencySuffix: true,
        },
      ];

      return {
        ...base,
        title: "Profit and Loss",
        subtitle: isCash ? `Payments Collected (${currency})` : `Income Billed (${currency})`,
        columns,
        rows,
        summaryCards: [
          { label: "Total Income", value: totalIncome, isMoney: true },
          { label: "Cost of Goods Sold", value: totalCogs, isMoney: true },
          { label: "Total Expenses", value: totalExpenses, isMoney: true },
          { label: `Net Profit (${currency})`, value: totalNetProfit, isMoney: true },
        ],
        footnotes: [
          isCash
            ? "*Income is counted when a payment is received (cash basis). Amounts exclude the sales tax share of each payment."
            : "*Income is counted when an invoice is issued (accrual basis). Amounts exclude sales tax.",
          "Expenses exclude recoverable sales tax recorded on them; tax that isn't recoverable is part of their cost.",
          isCash
            ? "Also includes other income, bills when paid, and manual journal entries to income and expense accounts."
            : "Also includes credit notes, other income, bills, and manual journal entries to income and expense accounts, so net profit matches Current Year Earnings on the Balance Sheet.",
        ],
      };
    }

    case "tax-summary": {
      const allTaxes = db.select().from(taxes).all();
      const taxByName = new Map(allTaxes.map((t) => [(t.name ?? "").trim(), t]));

      // Accrual: invoices issued in the period, full tax. Cash: invoices with cash received or
      // refunded in the period, each receipt carrying its allocated share of the invoice's tax
      // (#172), the same split as the cash Profit and Loss. Payments made from a credit aren't cash.
      const isCashTax = accountingMethod === "cash";
      const invoiceCash = isCashTax ? getInvoiceCash() : null;
      const notCashIds = new Set(
        getPayments()
          .filter((p) => !paidInCash(p))
          .map((p) => p.sourceId),
      );
      const cashCurrencyById = new Map<string, string>([
        ...getPayments().map((p): [string, string] => [p.sourceId, p.currencyCode]),
        ...getCreditRefunds().map((r): [string, string] => [r.id, r.currencyCode]),
      ]);
      /** An invoice's cash receipts in the period, with their allocation. */
      const cashStepsInPeriod = (invoiceId: string) =>
        (invoiceCash?.byInvoice.get(invoiceId)?.steps ?? []).filter(
          (st) =>
            !notCashIds.has(st.id) &&
            cashCurrencyById.get(st.id) === currency &&
            inRange(st.date, period.start, period.end),
        );
      const periodInvoices = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          i.currencyCode === currency &&
          (isCashTax
            ? cashStepsInPeriod(i.sourceId).length > 0
            : inRange(i.createDate, period.start, period.end)),
      );
      const validInvIds = new Set(periodInvoices.map((i) => i.sourceId));
      const totalInvoiced = isCashTax
        ? fromMinor(
            periodInvoices.reduce(
              (sum, i) =>
                sum + cashStepsInPeriod(i.sourceId).reduce((s2, st) => s2 + st.allocatedMinor, 0),
              0,
            ),
          )
        : sumMoney(periodInvoices.map((i) => i.amount));

      type TaxBucket = {
        name: string;
        number: string | null;
        rate: string;
        /** Taxable sales (less credits), tax billed (less credits) and recoverable tax paid, minor units. */
        taxableMinor: number;
        billedMinor: number;
        paidMinor: number;
        /** Tax payments (remittances) for the period, net of refunds, in minor units. */
        remittedMinor: number;
      };
      const buckets = new Map<string, TaxBucket>();

      const ensureBucket = (rawName: string, fallbackRate?: string | null): TaxBucket => {
        const cleanName = rawName.trim();
        let b = buckets.get(cleanName);
        if (!b) {
          const def = taxByName.get(cleanName);
          b = {
            name: cleanName,
            number: def?.number ?? null,
            rate: fallbackRate || def?.amount || "0",
            taxableMinor: 0,
            billedMinor: 0,
            paidMinor: 0,
            remittedMinor: 0,
          };
          buckets.set(cleanName, b);
        } else if (!b.rate && fallbackRate) {
          b.rate = fallbackRate;
        }
        return b;
      };

      // Seed every tax the business has configured (registration numbers come from each tax row)
      for (const t of allTaxes) {
        if (t.name) {
          ensureBucket(t.name, t.amount);
        }
      }

      // Tax charged, credited and recoverable tax paid: the same tax lines the ledger posts to
      // Sales Taxes Payable (src/server/repositories/tax-lines.ts), so Net Tax Owing matches it.
      // On the cash basis an invoice's tax counts in the share of it paid in the period; credit
      // notes, other income and expenses count on their date. A vendor bill's tax counts on its
      // issue date (accrual) or as its payments in the period are made (cash, #160, #172).
      const billCash = isCashTax
        ? allocateBillCash(db, loadTaxRules(db, business.expenseTaxRecoverable))
        : null;
      const billPaymentIds = new Set<string>();
      if (billCash) {
        for (const bp of db.select().from(billPayments).all()) {
          if ((bp.currencyCode || baseCurrency).toUpperCase() === currency)
            billPaymentIds.add(bp.sourceId);
        }
      }
      const taxLines = loadTaxLines(db, {
        baseCurrency,
        invoices: getInvoiceData().invoices,
        invoiceLines: getInvoiceData().lines,
        rules: loadTaxRules(db, business.expenseTaxRecoverable),
      });
      // Taxable sales in total: each taxed line once, even with two taxes on it (each tax's row
      // shows the line's full amount, as FreshBooks does).
      let totalTaxableMinor = 0;
      const countedTaxable = new Set<string>();
      const addTaxLine = (
        tl: TaxLine,
        owedMinor: number,
        taxableMinor: number,
        stepId = "",
      ): void => {
        const b = ensureBucket(tl.taxName, tl.rate);
        if (tl.source === "expense" || tl.source === "bill") {
          b.paidMinor -= owedMinor;
        } else {
          b.billedMinor += owedMinor;
          b.taxableMinor += taxableMinor;
          const key = `${tl.lineKey}|${stepId}`;
          if (!countedTaxable.has(key)) {
            countedTaxable.add(key);
            totalTaxableMinor += taxableMinor;
          }
        }
      };
      /** Cash basis: a document's tax lines, split over its payments in the period. */
      const cashTaxLines = new Map<string, TaxLine[]>();
      for (const tl of taxLines) {
        if (tl.currencyCode !== currency) continue;
        if (tl.source === "invoice") {
          if (!validInvIds.has(tl.sourceId)) continue;
          if (isCashTax) {
            const key = `invoice:${tl.sourceId}`;
            cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
            continue;
          }
        } else if (tl.source === "bill" && billCash) {
          const key = `bill:${tl.sourceId}`;
          cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
          continue;
        } else if (!inRange(tl.date, period.start, period.end)) continue;
        addTaxLine(tl, tl.owedMinor, tl.taxableMinor);
      }
      // Cash basis: each payment (or refund) in the period carries its allocated share of the
      // document's tax, split over its tax lines; the taxable amount follows the same shares.
      for (const [key, lines] of cashTaxLines) {
        const isBill = key.startsWith("bill:");
        const id = key.slice(key.indexOf(":") + 1);
        const doc = isBill ? billCash?.byBill.get(id) : invoiceCash?.byInvoice.get(id);
        if (!doc) continue;
        const steps = isBill
          ? doc.steps.filter(
              (st) => billPaymentIds.has(st.id) && inRange(st.date, period.start, period.end),
            )
          : cashStepsInPeriod(id);
        // Bill tax lines are negative (tax paid); allocate their magnitude.
        const sign = isBill ? -1 : 1;
        for (const [stepIndex, st] of steps.entries()) {
          const owedParts = stepTaxPartsMinor(
            doc,
            st,
            lines.map((tl) => sign * tl.owedMinor),
          );
          lines.forEach((tl, i) =>
            addTaxLine(
              tl,
              sign * owedParts[i],
              stepShareMinor(tl.taxableMinor, doc.grossMinor, st),
              String(stepIndex),
            ),
          );
        }
      }

      // Tax payments (remittances) and refunds for the period: counted on the end of the period
      // they cover, else on their payment date (the same rule as the Tax Payments report).
      for (const tp of taxPaymentsForPeriod(db, currency, period.start, period.end)) {
        const b = ensureBucket(tp.taxName);
        b.remittedMinor += tp.amountMinor;
      }
      const decimals = currencyDecimals(currency);
      const remitted = (minor: number) => Number(formatMinor(minor, decimals));

      // Sort: active taxes first, then taxes with a registration number, then the rest
      const allBuckets = Array.from(buckets.values()).sort((a, b) => {
        const aActive = a.billedMinor !== 0 || a.paidMinor !== 0 || a.remittedMinor !== 0 ? 1 : 0;
        const bActive = b.billedMinor !== 0 || b.paidMinor !== 0 || b.remittedMinor !== 0 ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aReg = a.number ? 1 : 0;
        const bReg = b.number ? 1 : 0;
        if (aReg !== bReg) return bReg - aReg;
        return a.name.localeCompare(b.name);
      });

      const rows: ReportRow[] = allBuckets.map((b) => {
        const netOwing = fromMinor(b.billedMinor - b.paidMinor);
        const label = b.number ? `${b.name} (#${b.number})` : b.name;
        const paid = remitted(b.remittedMinor);
        return {
          label,
          cells: [
            `${b.rate}%`,
            fromMinor(b.taxableMinor),
            fromMinor(b.billedMinor),
            fromMinor(b.paidMinor),
            netOwing,
            paid,
            addMoney(netOwing, -paid),
          ],
          kind: "line",
        };
      });

      const sumBuckets = (pick: (b: TaxBucket) => number) =>
        fromMinor(allBuckets.reduce((sum, b) => sum + pick(b), 0));
      const totTaxable = fromMinor(totalTaxableMinor);
      const totBilled = sumBuckets((b) => b.billedMinor);
      const totPaid = sumBuckets((b) => b.paidMinor);
      const totNet = addMoney(totBilled, -totPaid);
      const totRemitted = remitted(allBuckets.reduce((sum, b) => sum + b.remittedMinor, 0));
      const totBalance = addMoney(totNet, -totRemitted);

      rows.push({
        label: "Total Invoiced (Including Tax-Exempt)",
        cells: ["—", totalInvoiced, totBilled, totPaid, totNet, totRemitted, totBalance],
        kind: "subtotal",
      });
      rows.push({
        label: `Net Tax Owing (${currency})`,
        cells: ["", totTaxable, totBilled, totPaid, totNet, totRemitted, totBalance],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Sales Tax Summary",
        subtitle: `${accountingMethod === "cash" ? "Cash Based" : "Accrual (Invoice Based)"} (${currency})`,
        columns: [
          { key: "taxName", label: "Tax Name" },
          { key: "taxRate", label: "Tax Rate" },
          { key: "taxableInvoiced", label: "Taxable Invoiced", num: true },
          { key: "taxesBilled", label: "Taxes Billed (Sales)", num: true },
          { key: "taxesPaid", label: "Taxes Paid (Expenses)", num: true },
          { key: "netTaxOwing", label: "Net Tax Owing", num: true },
          { key: "taxPayments", label: "Tax Payments", num: true },
          { key: "balanceOwing", label: "Balance Owing", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Invoiced", value: totalInvoiced, isMoney: true },
          { label: "Taxes Billed (Sales)", value: totBilled, isMoney: true },
          { label: "Taxes Paid (Expenses)", value: totPaid, isMoney: true },
          { label: "Net Tax Owing", value: totNet, isMoney: true },
          { label: "Tax Payments", value: totRemitted, isMoney: true },
          { label: "Balance Owing", value: totBalance, isMoney: true },
        ],
        footnotes: [
          "Tax Payments are the sales tax you paid to (or got back from) the tax agency for this period: payments recorded in Accounting → Tax Payments that cover a period ending in these dates, or are dated in them when no period is given. Balance Owing is Net Tax Owing less those payments.",
        ],
      };
    }

    case "tax-payments": {
      // Every sales tax payment (remittance) and refund for the period, by date, with a total per
      // tax, reconciled with the Sales Tax Summary for the same period, method and currency.
      const list = taxPaymentsForPeriod(db, currency, period.start, period.end).sort(
        (a, b) =>
          taxPaymentReportDate(a).localeCompare(taxPaymentReportDate(b)) ||
          a.date.localeCompare(b.date),
      );
      const decimals = currencyDecimals(currency);
      const amt = (minor: number) => Number(formatMinor(minor, decimals));
      const byTax = new Map<string, number>();
      let totalMinor = 0;
      const rows: ReportRow[] = list.map((tp) => {
        byTax.set(tp.taxName, (byTax.get(tp.taxName) ?? 0) + tp.amountMinor);
        totalMinor += tp.amountMinor;
        return {
          label: tp.date,
          cells: [
            tp.taxName,
            tp.periodEnd ? `${tp.periodStart ?? "…"} – ${tp.periodEnd}` : "—",
            tp.reference || (tp.amountMinor < 0 ? "Refund" : "—"),
            tp.notes || "",
            amt(tp.amountMinor),
          ],
          kind: "line",
        };
      });
      if (rows.length === 0) {
        rows.push({
          label: "No tax payments for this period",
          cells: ["", "", "", "", 0],
          kind: "line",
        });
      }
      for (const [name, minor] of Array.from(byTax.entries()).sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        rows.push({
          label: `Total ${name}`,
          cells: ["", "", "", "", amt(minor)],
          kind: "subtotal",
        });
      }
      rows.push({
        label: `Total Tax Payments (${currency})`,
        cells: ["", "", "", "", amt(totalMinor)],
        kind: "total",
        currencySuffix: true,
      });
      const summary = runReport(db, "tax-summary", {
        start: period.start,
        end: period.end,
        currency,
        method: accountingMethod,
      });
      const owing = n(summary.summaryCards?.find((c) => c.label === "Net Tax Owing")?.value);
      const paid = amt(totalMinor);
      return {
        ...base,
        title: "Tax Payments",
        subtitle: `Sales tax paid and refunded (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "tax", label: "Tax" },
          { key: "period", label: "Period Covered" },
          { key: "reference", label: "Reference" },
          { key: "notes", label: "Notes" },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Net Tax Owing", value: owing, isMoney: true },
          { label: "Tax Payments", value: paid, isMoney: true },
          { label: "Balance Owing", value: addMoney(owing, -paid), isMoney: true },
        ],
        footnotes: [
          "Payments to the tax agency are positive, refunds from it negative. A payment counts in the period it covers (its period end), or on its payment date when no period is given.",
          `Net Tax Owing is the Sales Tax Summary for the same dates (${accountingMethod === "cash" ? "cash" : "accrual"} basis). Balance Owing is what is left to pay for the period.`,
        ],
      };
    }

    case "trial-balance": {
      const accounts = db.select().from(journalEntryAccounts).all();
      const subAccounts = db.select().from(journalEntrySubAccounts).all();
      const acctById = new Map(accounts.map((a) => [a.sourceId, a]));
      const subById = new Map(subAccounts.map((s) => [s.sourceId, s]));

      const details = pointInTimeLines(
        loadEnrichedJournalDetails(
          db,
          getInvoiceData().invoices,
          getPayments(),
          getInvoiceData().lines,
          baseCurrency,
        ),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth),
        currency,
      );

      type SubAgg = {
        accountNumber: string;
        accountName: string;
        subAccountNumber: string;
        subAccountName: string;
        accountType: string;
        debit: number;
        credit: number;
      };
      const groups = new Map<string, SubAgg>();

      for (const d of details) {
        const acct = d.accountSourceId ? acctById.get(d.accountSourceId) : undefined;
        const sub = d.subAccountSourceId ? subById.get(d.subAccountSourceId) : undefined;
        const acctNum = d.accountNumber || acct?.accountNumber || "";
        const acctName = d.accountName || acct?.accountName || acct?.name || "Account";
        const subNum = d.subAccountNumber || sub?.subAccountNumber || "";
        const subName = d.subAccountName || sub?.name || acctName;
        const acctType = d.accountType || acct?.accountType || "asset";

        const key = `${acctNum}:${subNum}:${subName}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            accountNumber: acctNum,
            accountName: acctName,
            subAccountNumber: subNum,
            subAccountName: subName,
            accountType: acctType,
            debit: 0,
            credit: 0,
          };
          groups.set(key, g);
        }
        g.debit = addMoney(g.debit, d.debitAmount);
        g.credit = addMoney(g.credit, d.creditAmount);
      }

      const sorted = Array.from(groups.values()).sort((a, b) => {
        const na = Number(a.accountNumber) || 0;
        const nb = Number(b.accountNumber) || 0;
        if (na !== nb) return na - nb;
        return (Number(a.subAccountNumber) || 0) - (Number(b.subAccountNumber) || 0);
      });

      const rows: ReportRow[] = [];
      let totalDebit = 0;
      let totalCredit = 0;

      for (const g of sorted) {
        const net = addMoney(g.debit, -g.credit);
        if (Math.abs(net) < 0.005) continue;
        const netDebit = net > 0 ? net : 0;
        const netCredit = net < 0 ? Math.abs(net) : 0;
        totalDebit = addMoney(totalDebit, netDebit);
        totalCredit = addMoney(totalCredit, netCredit);
        // The account number belongs to the account, not to the category or tax under it.
        const acctLabel = g.accountNumber ? `${g.accountName} (${g.accountNumber})` : g.accountName;
        const label =
          g.subAccountName && g.subAccountName !== g.accountName
            ? `${acctLabel} — ${g.subAccountName}${g.subAccountNumber ? ` (${g.subAccountNumber})` : ""}`
            : acctLabel;
        rows.push({
          label,
          cells: [g.accountType.toUpperCase(), netDebit, netCredit],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      if (rows.length === 0) {
        rows.push({
          label: `No ledger activity in ${currency} as of ${period.end}`,
          cells: ["—", 0, 0],
          kind: "line",
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: ["", totalDebit, totalCredit],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Trial Balance",
        subtitle: `As of ${period.end} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "type", label: "Type" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Debits", value: totalDebit, isMoney: true },
          { label: "Total Credits", value: totalCredit, isMoney: true },
          { label: "Active Accounts", value: Math.max(0, rows.length - 1) },
        ],
      };
    }

    case "account-balances": {
      // Per-account balances as of period.end, used by the Chart of Accounts page.
      // cells: [accountSourceId, subAccountSourceId, accountNumber, accountType, balance]
      const lines = pointInTimeLines(
        loadEnrichedJournalDetails(
          db,
          getInvoiceData().invoices,
          getPayments(),
          getInvoiceData().lines,
          baseCurrency,
        ),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth),
        currency,
      );
      type Agg = {
        accountSourceId: string;
        subAccountSourceId: string;
        name: string;
        number: string;
        type: string;
        minor: number;
      };
      const byKey = new Map<string, Agg>();
      const add = (key: string, init: Omit<Agg, "minor">, minor: number) => {
        const a = byKey.get(key) ?? { ...init, minor: 0 };
        a.minor += minor;
        byKey.set(key, a);
      };
      for (const d of lines) {
        const debitNormal = d.accountType === "asset" || d.accountType === "expense";
        const minor = debitNormal
          ? toMinor(d.debitAmount) - toMinor(d.creditAmount)
          : toMinor(d.creditAmount) - toMinor(d.debitAmount);
        const acctKey = d.accountSourceId
          ? `a:${d.accountSourceId}`
          : `n:${d.accountNumber}:${d.accountName}`;
        add(
          acctKey,
          {
            accountSourceId: d.accountSourceId ?? "",
            subAccountSourceId: "",
            name: d.accountName,
            number: d.accountNumber,
            type: d.accountType,
          },
          minor,
        );
        if (d.subAccountSourceId) {
          add(
            `s:${d.subAccountSourceId}`,
            {
              accountSourceId: d.accountSourceId ?? "",
              subAccountSourceId: d.subAccountSourceId,
              name: d.subAccountName,
              number: d.subAccountNumber,
              type: d.accountType,
            },
            minor,
          );
        }
      }
      const rows: ReportRow[] = Array.from(byKey.values())
        .sort((a, b) => a.number.localeCompare(b.number))
        .map((a) => ({
          label: a.name,
          cells: [a.accountSourceId, a.subAccountSourceId, a.number, a.type, fromMinor(a.minor)],
          kind: "line" as const,
        }));
      return {
        ...base,
        title: "Account Balances",
        subtitle: `As of ${period.end} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "accountSourceId", label: "Account ID" },
          { key: "subAccountSourceId", label: "Sub-account ID" },
          { key: "number", label: "Number" },
          { key: "type", label: "Type" },
          { key: "balance", label: "Balance", num: true },
        ],
        rows,
      };
    }

    case "general-ledger": {
      const details = loadEnrichedJournalDetails(
        db,
        getInvoiceData().invoices,
        getPayments(),
        getInvoiceData().lines,
        baseCurrency,
      ).filter(
        (d) => d.currencyCode === currency && inRange(d.userEnteredDate, period.start, period.end),
      );

      type AcctLedger = {
        accountNumber: string;
        accountName: string;
        subAccountName: string;
        accountType: string;
        entries: EnrichedJournalDetail[];
      };
      const byAcct = new Map<string, AcctLedger>();
      for (const d of details) {
        const key = `${d.accountNumber}:${d.subAccountName}`;
        let group = byAcct.get(key);
        if (!group) {
          group = {
            accountNumber: d.accountNumber,
            accountName: d.accountName,
            subAccountName: d.subAccountName,
            accountType: d.accountType,
            entries: [],
          };
          byAcct.set(key, group);
        }
        group.entries.push(d);
      }

      const sortedGroups = Array.from(byAcct.values()).sort(
        (a, b) => (Number(a.accountNumber) || 0) - (Number(b.accountNumber) || 0),
      );

      const rows: ReportRow[] = [];
      let grandDebit = 0;
      let grandCredit = 0;

      for (const g of sortedGroups) {
        const headerTitle =
          g.subAccountName && g.subAccountName !== g.accountName
            ? `${g.accountNumber} · ${g.accountName} — ${g.subAccountName}`
            : `${g.accountNumber} · ${g.accountName}`;
        rows.push({
          label: headerTitle,
          cells: ["", "", "", ""],
          kind: "section",
        });

        g.entries.sort((a, b) => a.userEnteredDate.localeCompare(b.userEnteredDate));
        let running = 0;
        let subDebit = 0;
        let subCredit = 0;

        for (const e of g.entries) {
          subDebit = addMoney(subDebit, e.debitAmount);
          subCredit = addMoney(subCredit, e.creditAmount);
          const delta =
            g.accountType === "liability" ||
            g.accountType === "equity" ||
            g.accountType === "income"
              ? e.creditAmount - e.debitAmount
              : e.debitAmount - e.creditAmount;
          running = addMoney(running, delta);

          const clientLabel = e.clientSourceId ? clientName(e.clientSourceId) : "";
          const descParts = [
            e.description || e.detailType.toUpperCase(),
            clientLabel && clientLabel !== "—" ? `(${clientLabel})` : "",
          ].filter(Boolean);

          rows.push({
            label: e.userEnteredDate,
            cells: [
              descParts.join(" "),
              e.debitAmount > 0 ? e.debitAmount : "",
              e.creditAmount > 0 ? e.creditAmount : "",
              running,
            ],
            kind: "line",
            indent: true,
            indentLevel: 1,
          });
        }

        grandDebit = addMoney(grandDebit, subDebit);
        grandCredit = addMoney(grandCredit, subCredit);

        rows.push({
          label: `Total ${g.accountName} — ${g.subAccountName}`,
          cells: ["", subDebit, subCredit, running],
          kind: "subtotal",
        });
      }

      rows.push({
        label: `Total General Ledger (${currency})`,
        cells: ["", grandDebit, grandCredit, addMoney(grandDebit, -grandCredit)],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "General Ledger",
        subtitle: `Complete Double-Entry Transaction Record (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "desc", label: "Transaction / Description" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
          { key: "balance", label: "Net Balance", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Debits", value: grandDebit, isMoney: true },
          { label: "Total Credits", value: grandCredit, isMoney: true },
          { label: "Journal Lines", value: details.length },
        ],
      };
    }

    case "balance-sheet": {
      const details = pointInTimeLines(
        loadEnrichedJournalDetails(
          db,
          getInvoiceData().invoices,
          getPayments(),
          getInvoiceData().lines,
          baseCurrency,
        ),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth),
        currency,
      );

      type SubBal = {
        accountNumber: string;
        accountName: string;
        subAccountName: string;
        accountType: string;
        debit: number;
        credit: number;
      };
      const bySub = new Map<string, SubBal>();
      for (const d of details) {
        const key = `${d.accountNumber}:${d.subAccountName}`;
        let b = bySub.get(key);
        if (!b) {
          b = {
            accountNumber: d.accountNumber,
            accountName: d.accountName,
            subAccountName: d.subAccountName,
            accountType: d.accountType,
            debit: 0,
            credit: 0,
          };
          bySub.set(key, b);
        }
        b.debit = addMoney(b.debit, d.debitAmount);
        b.credit = addMoney(b.credit, d.creditAmount);
      }

      const bsLabel = (x: SubBal): string => {
        const acctLabel = x.accountNumber ? `${x.accountName} (${x.accountNumber})` : x.accountName;
        return x.subAccountName && x.subAccountName !== x.accountName
          ? `${acctLabel} — ${x.subAccountName}`
          : acctLabel;
      };
      const allSubs = Array.from(bySub.values()).sort(
        (a, b) => (Number(a.accountNumber) || 0) - (Number(b.accountNumber) || 0),
      );

      const assetRows: ReportRow[] = [];
      let totalAssets = 0;
      for (const s of allSubs.filter((x) => x.accountType === "asset")) {
        const bal = addMoney(s.debit, -s.credit);
        if (Math.abs(bal) < 0.005) continue;
        totalAssets = addMoney(totalAssets, bal);
        assetRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const liabilityRows: ReportRow[] = [];
      let totalLiabilities = 0;
      for (const s of allSubs.filter((x) => x.accountType === "liability")) {
        const bal = addMoney(s.credit, -s.debit);
        if (Math.abs(bal) < 0.005) continue;
        totalLiabilities = addMoney(totalLiabilities, bal);
        liabilityRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const equityRows: ReportRow[] = [];
      let totalEquity = 0;
      for (const s of allSubs.filter((x) => x.accountType === "equity")) {
        const bal = addMoney(s.credit, -s.debit);
        if (Math.abs(bal) < 0.005) continue;
        totalEquity = addMoney(totalEquity, bal);
        equityRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const netIncome = sumMoney(
        allSubs.flatMap((x) =>
          x.accountType === "income"
            ? [x.credit, -x.debit]
            : x.accountType === "expense"
              ? [x.credit, -x.debit]
              : [],
        ),
      );
      totalEquity = addMoney(totalEquity, netIncome);
      equityRows.push({
        label: "Current Year Earnings",
        cells: [netIncome],
        kind: "line",
        indent: true,
        indentLevel: 1,
      });

      const totalLiabAndEquity = addMoney(totalLiabilities, totalEquity);

      return {
        ...base,
        title: "Balance Sheet",
        subtitle: `As of ${period.end} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "balance", label: "Balance", num: true },
        ],
        rows: [
          { label: "Assets", cells: [""], kind: "section" },
          ...assetRows,
          { label: "Total Assets", cells: [totalAssets], kind: "subtotal" },
          { label: "Liabilities", cells: [""], kind: "section" },
          ...liabilityRows,
          { label: "Total Liabilities", cells: [totalLiabilities], kind: "subtotal" },
          { label: "Equity", cells: [""], kind: "section" },
          ...equityRows,
          { label: "Total Equity", cells: [totalEquity], kind: "subtotal" },
          {
            label: `Total Liabilities & Equity (${currency})`,
            cells: [totalLiabAndEquity],
            kind: "total",
            currencySuffix: true,
          },
        ],
        summaryCards: [
          { label: "Total Assets", value: totalAssets, isMoney: true },
          { label: "Total Liabilities", value: totalLiabilities, isMoney: true },
          { label: "Total Equity", value: totalEquity, isMoney: true },
        ],
      };
    }

    case "journal-entry":
    case "manual-journal-entry": {
      // journal_entry_details is the single source of ledger lines. Manual journal
      // entry rows only supply header metadata (name/description) for grouping.
      const manualHeaders = new Map(
        db
          .select()
          .from(manualJournalEntries)
          .all()
          .filter((m) => m.visibilityState !== 1)
          .map((m) => [m.sourceId, m]),
      );

      const details = loadEnrichedJournalDetails(
        db,
        getInvoiceData().invoices,
        getPayments(),
        getInvoiceData().lines,
        baseCurrency,
      )
        .filter(
          (d) =>
            d.currencyCode === currency && inRange(d.userEnteredDate, period.start, period.end),
        )
        .filter(
          (d) =>
            type !== "manual-journal-entry" ||
            d.detailType === "manual" ||
            manualHeaders.has(d.entryId),
        )
        .sort(
          (a, b) =>
            b.userEnteredDate.localeCompare(a.userEnteredDate) ||
            a.entryId.localeCompare(b.entryId) ||
            b.debitAmount - a.debitAmount,
        );

      const rows: ReportRow[] = [];
      let totalDebitMinor = 0;
      let totalCreditMinor = 0;
      let lastEntry: string | null = null;

      for (const d of details) {
        if (d.entryId !== lastEntry) {
          lastEntry = d.entryId;
          const header = manualHeaders.get(d.entryId);
          if (header) {
            rows.push({
              label: d.userEnteredDate,
              cells: [header.name || "Manual Journal Entry", "", header.description || "", "", ""],
              kind: "section",
            });
          }
        }
        totalDebitMinor += toMinor(d.debitAmount);
        totalCreditMinor += toMinor(d.creditAmount);
        rows.push({
          label: d.userEnteredDate,
          cells: [
            [d.accountNumber, d.subAccountNumber].filter(Boolean).join("-"),
            d.subAccountName && d.subAccountName !== d.accountName
              ? `${d.accountName}: ${d.subAccountName}`
              : d.accountName,
            d.description || d.detailType,
            d.debitAmount > 0 ? d.debitAmount : "",
            d.creditAmount > 0 ? d.creditAmount : "",
          ],
          kind: "line",
          indent: manualHeaders.has(d.entryId),
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: ["", "", "", fromMinor(totalDebitMinor), fromMinor(totalCreditMinor)],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: type === "manual-journal-entry" ? "Manual Journal Entries" : "Journal Entry",
        subtitle: `Journal Entries & Adjustments (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "code", label: "Account #" },
          { key: "account", label: "Account" },
          { key: "desc", label: "Description" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
        ],
        rows,
      };
    }

    case "expense-report": {
      const monthBuckets = getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;

      const exps = visible(db.select().from(expenses).all()).filter(
        (e) =>
          e.visibilityState !== 1 &&
          (e.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(e.date, period.start, period.end),
      );
      const categoriesAt = loadCategoriesAt(db);

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const ym = dateStr.slice(0, 7);
        return monthBuckets.findIndex((b) => b.key === ym);
      };

      const makeSeries = (): number[] => new Array(colCount).fill(0);
      const byCat = new Map<string, { monthly: number[]; total: number }>();
      const monthlyTotals = makeSeries();
      let grandTotal = 0;

      for (const e of exps) {
        const amt = n(e.amount);
        grandTotal = addMoney(grandTotal, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);

        const c = e.categorySourceId ? categoriesAt(e.date).get(e.categorySourceId) : undefined;
        const label = c?.category ?? "Uncategorized Expenses";
        let entry = byCat.get(label);
        if (!entry) {
          entry = { monthly: makeSeries(), total: 0 };
          byCat.set(label, entry);
        }
        entry.total = addMoney(entry.total, amt);
        if (idx >= 0) entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(round2), round2(tot)] : [round2(tot)];

      const rows: ReportRow[] = Array.from(byCat.entries())
        .sort((a, b) => b[1].total - a[1].total)
        .map(([label, v]) => ({
          label,
          cells: cellsFor(v.monthly, v.total),
          kind: "line" as const,
          clickable: true,
        }));

      if (rows.length === 0) {
        rows.push({
          label: "No expenses recorded for this currency in the selected period",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
        });
      }

      rows.push({
        label: `Total Expenses (${currency})`,
        cells: cellsFor(monthlyTotals, grandTotal),
        kind: "total",
        currencySuffix: true,
      });

      const columns: ReportColumn[] = [
        { key: "label", label: "Expense Category" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "amount", label: "Total", num: true },
      ];

      return {
        ...base,
        title: "Expense Report",
        subtitle: `Expenses by Category (${currency})`,
        columns,
        rows,
        footnotes: (() => {
          const taxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
          const tax = fromMinor(exps.reduce((acc, e) => acc + (taxMinor.get(e.sourceId) ?? 0), 0));
          const notes = [
            "Amounts are the full amount paid, including any sales tax recorded on the expense.",
          ];
          if (tax !== 0) {
            notes.push(
              `${tax.toFixed(2)} ${currency} of that is recoverable sales tax. Profit and Loss counts these expenses without it (${addMoney(grandTotal, -tax).toFixed(2)} ${currency}).`,
            );
          }
          return notes;
        })(),
        summaryCards: [
          { label: "Total Expenses", value: grandTotal, isMoney: true },
          { label: "Expense Count", value: exps.length },
          { label: "Categories", value: byCat.size },
        ],
      };
    }

    case "revenue-by-client": {
      const isCash = accountingMethod === "cash";
      const monthBuckets = getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const ym = dateStr.slice(0, 7);
        return monthBuckets.findIndex((b) => b.key === ym);
      };
      const makeSeries = (): number[] => new Array(colCount).fill(0);

      const byClient = new Map<string, { name: string; monthly: number[]; total: number }>();
      const monthlyTotals = makeSeries();
      let grandTotal = 0;

      if (isCash) {
        const periodPays = getPayments().filter(
          (p) =>
            p.visibilityState !== 1 &&
            paidInCash(p) &&
            p.currencyCode === currency &&
            inRange(p.date, period.start, period.end),
        );
        const invoiceById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));
        for (const p of periodPays) {
          const name = clientName(p.clientSourceId, p.clientFallbackName);
          const amt = receiptIncome(getInvoiceCash().byEntry, p.sourceId, p.amount);
          let entry = byClient.get(name);
          if (!entry) {
            entry = { name, monthly: makeSeries(), total: 0 };
            byClient.set(name, entry);
          }
          entry.total = addMoney(entry.total, amt);
          grandTotal = addMoney(grandTotal, amt);
          const idx = bucketIndex(p.date);
          if (idx >= 0) {
            entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
          }
        }
      } else {
        const periodInvs = getInvoiceData().invoices.filter(
          (i) =>
            i.visibilityState !== 1 &&
            i.status !== "1" &&
            i.status !== "draft" &&
            i.currencyCode === currency &&
            inRange(i.createDate, period.start, period.end),
        );
        for (const inv of periodInvs) {
          const name = clientName(inv.clientSourceId, inv.clientFallbackName);
          let entry = byClient.get(name);
          if (!entry) {
            entry = { name, monthly: makeSeries(), total: 0 };
            byClient.set(name, entry);
          }
          const amt = invoiceIncome(inv);
          entry.total = addMoney(entry.total, amt);
          grandTotal = addMoney(grandTotal, amt);
          const idx = bucketIndex(inv.createDate);
          if (idx >= 0) {
            entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
          }
        }
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(round2), round2(tot)] : [round2(tot)];

      const rows: ReportRow[] = Array.from(byClient.values())
        .sort((a, b) => b.total - a.total)
        .map((c) => ({
          label: c.name,
          cells: cellsFor(c.monthly, c.total),
          kind: "line" as const,
          clickable: true,
        }));

      if (rows.length === 0) {
        rows.push({
          label: "No client revenue for this currency in the selected period",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
        });
      }

      rows.push({
        label: `Total Revenue (${currency})`,
        cells: cellsFor(monthlyTotals, grandTotal),
        kind: "total",
        currencySuffix: true,
      });

      const columns: ReportColumn[] = [
        { key: "label", label: "Client" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "amount", label: "Total", num: true },
      ];

      return {
        ...base,
        title: "Revenue by Client",
        subtitle: `${isCash ? "Payments Collected" : "Revenue Billed"} (${currency})`,
        columns,
        rows,
        summaryCards: [
          { label: "Total Revenue", value: grandTotal, isMoney: true },
          { label: "Active Clients", value: byClient.size },
        ],
      };
    }

    case "invoice-details": {
      const invs = getInvoiceData()
        .invoices.filter(
          (i) =>
            i.visibilityState !== 1 &&
            i.status !== "1" &&
            i.status !== "draft" &&
            i.currencyCode === currency &&
            inRange(i.createDate, period.start, period.end),
        )
        .sort((a, b) => (b.createDate ?? "").localeCompare(a.createDate ?? ""));

      // Group invoices by client
      const byClient = new Map<string, EnrichedInvoice[]>();
      for (const i of invs) {
        const cname = clientName(i.clientSourceId, i.clientFallbackName);
        const list = byClient.get(cname) ?? [];
        list.push(i);
        byClient.set(cname, list);
      }

      const rows: ReportRow[] = [];
      let totAmount = 0;
      let totPaid = 0;
      let totOut = 0;

      for (const [cname, clientInvs] of byClient.entries()) {
        rows.push({
          label: cname,
          cells: ["", "", "", "", "", ""],
          kind: "section",
        });
        let cAmt = 0;
        let cPaid = 0;
        let cOut = 0;
        for (const i of clientInvs) {
          cAmt = addMoney(cAmt, i.amount);
          cPaid = addMoney(cPaid, i.paidAmount);
          cOut = addMoney(cOut, i.outstanding);
          rows.push({
            label: `#${i.invoiceNumber ?? i.sourceId}`,
            cells: [
              cname,
              i.createDate ?? "",
              (i.v3Status ?? i.status ?? "sent").toUpperCase(),
              i.amount,
              i.paidAmount,
              i.outstanding,
            ],
            kind: "line",
            indent: true,
            indentLevel: 1,
            clickable: true,
            href: `/invoices/${i.sourceId}`,
          });
        }
        totAmount = addMoney(totAmount, cAmt);
        totPaid = addMoney(totPaid, cPaid);
        totOut = addMoney(totOut, cOut);
        rows.push({
          label: `Total ${cname}`,
          cells: [
            "",
            "",
            `${clientInvs.length} invoice${clientInvs.length === 1 ? "" : "s"}`,
            cAmt,
            cPaid,
            cOut,
          ],
          kind: "subtotal",
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: ["", "", "", totAmount, totPaid, totOut],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Invoice Details",
        subtitle: `Billed Invoices Summary (${currency})`,
        columns: [
          { key: "num", label: "Invoice #" },
          { key: "client", label: "Client" },
          { key: "date", label: "Issue Date" },
          { key: "status", label: "Status" },
          { key: "amount", label: "Total", num: true },
          { key: "paid", label: "Paid", num: true },
          { key: "out", label: "Amount Due", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Invoiced", value: totAmount, isMoney: true },
          { label: "Total Paid", value: totPaid, isMoney: true },
          { label: "Total Outstanding", value: totOut, isMoney: true },
          { label: "Clients Billed", value: byClient.size },
        ],
      };
    }

    case "payments-collected": {
      // Credit-note applications are recorded as payments but no money was received.
      const pays = getPayments()
        .filter(
          (p) =>
            p.visibilityState !== 1 &&
            !p.fromCredit &&
            p.currencyCode === currency &&
            inRange(p.date, period.start, period.end),
        )
        .sort((a, b) => b.date.localeCompare(a.date));

      const rows: ReportRow[] = pays.map((p) => ({
        label: p.date,
        cells: [
          clientName(p.clientSourceId, p.clientFallbackName),
          p.invoiceNumber ? `#${p.invoiceNumber}` : "—",
          p.type || "Payment",
          p.note || "—",
          p.amount,
        ],
        kind: "line",
        clickable: true,
      }));

      const totalCollected = sumMoney(pays.map((p) => p.amount));

      rows.push({
        label: `Total Collected (${currency})`,
        cells: ["", "", "", "", totalCollected],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Payments Collected",
        subtitle: `Payments Received (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "invoice", label: "Invoice #" },
          { key: "method", label: "Method" },
          { key: "notes", label: "Description" },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Collected", value: totalCollected, isMoney: true },
          { label: "Payment Count", value: pays.length },
        ],
      };
    }

    case "accounts-aging": {
      // Balance as of the report date: today's balance plus any payment received after
      // that date, so a past aging report matches Accounts Receivable on the balance sheet.
      const paidAfterMinor = new Map<string, number>();
      for (const p of getPayments()) {
        if (p.visibilityState === 1 || !p.invoiceSourceId || !p.date || p.date <= period.end)
          continue;
        paidAfterMinor.set(
          p.invoiceSourceId,
          (paidAfterMinor.get(p.invoiceSourceId) ?? 0) + toMinor(p.amount),
        );
      }
      const outstandingAsOf = (i: EnrichedInvoice): number =>
        fromMinor(
          Math.max(
            0,
            Math.min(
              toMinor(i.amount),
              toMinor(i.outstanding) + (paidAfterMinor.get(i.sourceId) ?? 0),
            ),
          ),
        );
      const invs = getInvoiceData()
        .invoices.filter(
          (i) =>
            i.visibilityState !== 1 &&
            i.status !== "1" &&
            i.status !== "draft" &&
            i.currencyCode === currency &&
            Boolean(i.createDate) &&
            (i.createDate ?? "").slice(0, 10) <= period.end,
        )
        .map((i) => ({ ...i, outstanding: outstandingAsOf(i) }))
        .filter((i) => i.outstanding > 0);

      const buckets = new Map<string, [number, number, number, number, number]>();
      for (const i of invs) {
        const key = clientName(i.clientSourceId, i.clientFallbackName);
        const dueStr = i.dueDate || i.createDate || period.end;
        // Plain calendar-date difference: overdue days as of the report date.
        const days = calendarDaysBetween(dueStr.slice(0, 10), period.end);
        const b = buckets.get(key) ?? [0, 0, 0, 0, 0];
        const out = i.outstanding;
        if (days <= 0) b[0] = addMoney(b[0], out);
        else if (days <= 30) b[1] = addMoney(b[1], out);
        else if (days <= 60) b[2] = addMoney(b[2], out);
        else if (days <= 90) b[3] = addMoney(b[3], out);
        else b[4] = addMoney(b[4], out);
        buckets.set(key, b);
      }

      const rows: ReportRow[] = Array.from(buckets.entries())
        .map(([label, b]) => {
          const rowTot = sumMoney(b);
          return {
            label,
            cells: [...b, rowTot],
            kind: "line" as const,
            clickable: true,
          };
        })
        .sort((a, b) => n(b.cells[5]) - n(a.cells[5]));

      const totals = rows.reduce(
        (acc, r) => acc.map((x, i) => addMoney(x, n(r.cells[i]))),
        [0, 0, 0, 0, 0, 0],
      );

      rows.push({
        label: `Total Accounts Receivable (${currency})`,
        cells: totals,
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Accounts Aging",
        subtitle: `Unpaid Invoices Aging as of ${period.end} (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "cur", label: "Current", num: true },
          { key: "1", label: "1–30", num: true },
          { key: "2", label: "31–60", num: true },
          { key: "3", label: "61–90", num: true },
          { key: "4", label: "91+", num: true },
          { key: "tot", label: "Total", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Outstanding", value: totals[5], isMoney: true },
          { label: "1–30 Days", value: totals[1], isMoney: true },
          { label: "31–90 Days", value: addMoney(totals[2], totals[3]), isMoney: true },
          { label: "91+ Days Overdue", value: totals[4], isMoney: true },
        ],
      };
    }

    case "accounts-payable-aging": {
      const allVendors = db.select().from(billVendors).all();
      const vendorName = (id: string | null) =>
        allVendors.find((v) => v.sourceId === id)?.name || "Vendor";

      // As of the report date (#158): bills and payments dated after it don't count, the same way
      // Accounts Receivable Aging handles later payments, so this agrees with the trial balance.
      const buckets = new Map<string, [number, number, number, number, number]>();
      for (const { bill: b, outstandingMinor } of billsOutstandingAsOf(
        db,
        currency,
        baseCurrency,
        period.end,
      )) {
        const key = vendorName(b.vendorSourceId);
        const dueStr = b.dueDate || b.issueDate || period.end;
        // Plain calendar-date difference: overdue days as of the report date.
        const days = calendarDaysBetween(dueStr.slice(0, 10), period.end);
        const arr = buckets.get(key) ?? [0, 0, 0, 0, 0];
        const out = fromMinor(outstandingMinor);
        if (days <= 0) arr[0] = addMoney(arr[0], out);
        else if (days <= 30) arr[1] = addMoney(arr[1], out);
        else if (days <= 60) arr[2] = addMoney(arr[2], out);
        else if (days <= 90) arr[3] = addMoney(arr[3], out);
        else arr[4] = addMoney(arr[4], out);
        buckets.set(key, arr);
      }

      const rows: ReportRow[] = Array.from(buckets.entries()).map(([label, b]) => ({
        label,
        cells: [...b, sumMoney(b)],
        kind: "line",
      }));
      const totals = rows.reduce(
        (acc, r) => acc.map((x, i) => addMoney(x, n(r.cells[i]))),
        [0, 0, 0, 0, 0, 0],
      );
      if (rows.length === 0) {
        rows.push({
          label: "No outstanding vendor bills for this currency",
          cells: [0, 0, 0, 0, 0, 0],
          kind: "line",
        });
      }
      rows.push({
        label: `Total Accounts Payable (${currency})`,
        cells: totals,
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Accounts Payable Aging",
        subtitle: `Unpaid Bills by Vendor as of ${period.end} (${currency})`,
        columns: [
          { key: "vendor", label: "Vendor" },
          { key: "cur", label: "Current", num: true },
          { key: "1", label: "1–30", num: true },
          { key: "2", label: "31–60", num: true },
          { key: "3", label: "61–90", num: true },
          { key: "4", label: "91+", num: true },
          { key: "tot", label: "Total", num: true },
        ],
        rows,
      };
    }

    case "item-sales": {
      const validInvs = new Map(
        getInvoiceData()
          .invoices.filter(
            (i) =>
              i.visibilityState !== 1 &&
              i.status !== "1" &&
              i.status !== "draft" &&
              i.currencyCode === currency &&
              inRange(i.createDate, period.start, period.end),
          )
          .map((i) => [i.sourceId, i]),
      );

      const byItem = new Map<
        string,
        { qty: number; unitTotal: number; count: number; tax: number; amount: number }
      >();

      for (const l of getInvoiceData().lines) {
        if (!validInvs.has(l.invoiceSourceId)) continue;
        const key = (l.name || l.description || "General Item").trim();
        const cur = byItem.get(key) ?? { qty: 0, unitTotal: 0, count: 0, tax: 0, amount: 0 };
        cur.qty = round2(cur.qty + (l.quantity || 1));
        cur.unitTotal = addMoney(cur.unitTotal, l.unitCostAmount);
        cur.count += 1;
        cur.tax = addMoney(cur.tax, l.taxAmount1, l.taxAmount2);
        cur.amount = addMoney(cur.amount, l.discountedAmount);
        byItem.set(key, cur);
      }

      const sorted = Array.from(byItem.entries())
        .sort((a, b) => b[1].amount - a[1].amount)
        .slice(0, 200);

      const rows: ReportRow[] = sorted.map(([label, v]) => {
        const avgPrice = v.qty > 0 ? round2(v.amount / v.qty) : v.unitTotal;
        return {
          label,
          cells: [v.qty, avgPrice, v.tax, v.amount],
          kind: "line",
          clickable: true,
        };
      });

      const totQty = sumMoney(sorted.map(([, v]) => v.qty));
      const totTax = sumMoney(sorted.map(([, v]) => v.tax));
      const totAmt = sumMoney(sorted.map(([, v]) => v.amount));

      rows.push({
        label: `Total Item Sales (${currency})`,
        cells: [totQty, "", totTax, totAmt],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Item Sales",
        subtitle: `Sales Breakdown by Line Item (${currency})`,
        columns: [
          { key: "item", label: "Item / Line Name" },
          { key: "qty", label: "Qty Sold" },
          { key: "avg", label: "Avg Price", num: true },
          { key: "tax", label: "Taxes", num: true },
          { key: "amount", label: "Total Revenue", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Revenue", value: totAmt, isMoney: true },
          { label: "Total Units Sold", value: totQty },
          { label: "Distinct Items", value: byItem.size },
        ],
      };
    }

    case "cash-flow": {
      // Built from the ledger's cash and bank accounts, so it includes manual journal
      // entries to cash and its closing balance matches Cash on the balance sheet.
      const cashLines = loadEnrichedJournalDetails(
        db,
        getInvoiceData().invoices,
        getPayments(),
        getInvoiceData().lines,
        baseCurrency,
      ).filter((d) => d.currencyCode === currency && Boolean(d.userEnteredDate) && isCashLine(d));
      let openingMinor = 0;
      let inMinor = 0;
      let outMinor = 0;
      const months = new Map<string, { inMinor: number; outMinor: number }>();
      const monthBuckets = getMonthBuckets(period.start, period.end);
      if (monthBuckets) {
        for (const b of monthBuckets) months.set(b.key, { inMinor: 0, outMinor: 0 });
      }
      for (const d of cashLines) {
        const net = toMinor(d.debitAmount) - toMinor(d.creditAmount);
        if (d.userEnteredDate < period.start) {
          openingMinor += net;
          continue;
        }
        if (d.userEnteredDate > period.end) continue;
        const k = d.userEnteredDate.slice(0, 7);
        const m = months.get(k) ?? { inMinor: 0, outMinor: 0 };
        // Money in and money out are shown separately, even within one entry.
        m.inMinor += toMinor(d.debitAmount);
        m.outMinor += toMinor(d.creditAmount);
        inMinor += toMinor(d.debitAmount);
        outMinor += toMinor(d.creditAmount);
        months.set(k, m);
      }

      const opening = fromMinor(openingMinor);
      let runningMinor = openingMinor;
      const rows: ReportRow[] = [
        { label: "Opening Cash Balance", cells: ["", "", "", opening], kind: "subtotal" },
        ...Array.from(months.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([m, v]): ReportRow => {
            const netMinor = v.inMinor - v.outMinor;
            runningMinor += netMinor;
            return {
              label: m,
              cells: [
                fromMinor(v.inMinor),
                fromMinor(v.outMinor),
                fromMinor(netMinor),
                fromMinor(runningMinor),
              ],
              kind: "line",
            };
          }),
      ];

      const tin = fromMinor(inMinor);
      const tout = fromMinor(outMinor);
      const tnet = fromMinor(inMinor - outMinor);
      const closing = fromMinor(openingMinor + inMinor - outMinor);

      rows.push({
        label: `Total Net Cash Flow (${currency})`,
        cells: [tin, tout, tnet, closing],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Cash Flow",
        subtitle: `Cash Inflows & Outflows (${currency})`,
        columns: [
          { key: "month", label: "Month" },
          { key: "in", label: "Cash In", num: true },
          { key: "out", label: "Cash Out", num: true },
          { key: "net", label: "Net Cash Flow", num: true },
          { key: "ending", label: "Cash Balance", num: true },
        ],
        rows,
        footnotes: [
          "Cash in and out of your cash and bank accounts: payments received (not credits applied), other income, expenses, bill payments, sales tax payments and manual journal entries. The cash balance includes everything before the start date.",
        ],
        summaryCards: [
          { label: "Opening Cash", value: opening, isMoney: true },
          { label: "Total Cash In", value: tin, isMoney: true },
          { label: "Total Cash Out", value: tout, isMoney: true },
          { label: "Net Cash Flow", value: tnet, isMoney: true },
          { label: "Closing Cash", value: closing, isMoney: true },
        ],
      };
    }

    case "credit-balance": {
      // Per client: credit issued (credit notes and overpayments), applied to invoices, refunded,
      // and what is still available. Applied comes from the credit payments, refunded from the
      // refunds recorded on each credit, so it agrees with Client Credits on the balance sheet.
      const notes = visible(db.select().from(creditNotes).all()).filter(
        (cn) =>
          cn.visibilityState !== 1 &&
          (cn.v3Status ?? cn.status ?? "").toLowerCase() !== "draft" &&
          (cn.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const appliedMinorByCredit = new Map<string, number>();
      for (const p of db.select().from(payments).all()) {
        if (p.visibilityState === 1 || !p.creditNoteSourceId) continue;
        appliedMinorByCredit.set(
          p.creditNoteSourceId,
          (appliedMinorByCredit.get(p.creditNoteSourceId) ?? 0) + toMinor(n(p.amount)),
        );
      }

      type ClientCredit = {
        name: string;
        issued: number;
        overpayments: number;
        applied: number;
        refunded: number;
        count: number;
      };
      const byClient = new Map<string, ClientCredit>();
      for (const cn of notes) {
        const key = cn.clientSourceId ?? "";
        const row = byClient.get(key) ?? {
          name: clientName(cn.clientSourceId),
          issued: 0,
          overpayments: 0,
          applied: 0,
          refunded: 0,
          count: 0,
        };
        const issuedMinor = toMinor(n(cn.amount));
        row.issued += issuedMinor;
        if (isOverpaymentCreditType(cn.creditType)) row.overpayments += issuedMinor;
        row.applied += appliedMinorByCredit.get(cn.sourceId) ?? 0;
        row.refunded += creditRefunds(cn.rawJson).reduce((acc, r) => acc + toMinor(n(r.amount)), 0);
        row.count += 1;
        byClient.set(key, row);
      }

      const rows: ReportRow[] = [];
      const totals = [0, 0, 0, 0, 0];
      const sorted = Array.from(byClient.entries()).sort((a, b) =>
        a[1].name.localeCompare(b[1].name),
      );
      for (const [, c] of sorted) {
        const remaining = Math.max(0, c.issued - c.applied - c.refunded);
        const cells = [c.issued, c.overpayments, c.applied, c.refunded, remaining];
        cells.forEach((v, i) => (totals[i] += v));
        rows.push({ label: c.name, cells: cells.map((v) => fromMinor(v)), kind: "line" });
      }

      // Imported clients can carry a FreshBooks credit balance with no credits behind it.
      for (const cl of getClients()) {
        if (cl.visibilityState === 1 || byClient.has(cl.sourceId)) continue;
        const arr = Array.isArray(cl.creditBalanceJson)
          ? (cl.creditBalanceJson as Array<{ amount?: { amount?: string; code?: string } }>)
          : [];
        for (const item of arr) {
          const code = (item?.amount?.code || baseCurrency).toUpperCase();
          const balMinor = toMinor(n(item?.amount?.amount));
          if (code === currency && balMinor > 0) {
            totals[0] += balMinor;
            totals[4] += balMinor;
            rows.push({
              label: clientName(cl.sourceId),
              cells: [fromMinor(balMinor), 0, 0, 0, fromMinor(balMinor)],
              kind: "line",
            });
          }
        }
      }

      if (rows.length === 0) {
        rows.push({
          label: "No client credit in this currency",
          cells: [0, 0, 0, 0, 0],
          kind: "line",
        });
      }

      rows.push({
        label: `Total Credit Balance (${currency})`,
        cells: totals.map((v) => fromMinor(v)),
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Credit Balance",
        subtitle: `Client Credits (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "issued", label: "Credit Issued", num: true },
          { key: "overpayments", label: "From Overpayments", num: true },
          { key: "applied", label: "Applied", num: true },
          { key: "refunded", label: "Refunded", num: true },
          { key: "remaining", label: "Available Credit", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Credit Issued", value: fromMinor(totals[0]), isMoney: true },
          { label: "Applied", value: fromMinor(totals[2]), isMoney: true },
          { label: "Refunded", value: fromMinor(totals[3]), isMoney: true },
          { label: "Available Credit", value: fromMinor(totals[4]), isMoney: true },
        ],
        footnotes: [
          "Credit Issued includes credit notes and overpayments (payments above an invoice's total). Available Credit is what the client can still apply to an invoice or be refunded; it matches Client Credits on the balance sheet.",
        ],
      };
    }

    case "online-payments": {
      const allOrders = visible(db.select().from(onlinePaymentOrders).all()).filter(
        (o) => (o.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const list = allOrders.filter((o) => inRange(o.transactionDate, period.start, period.end));
      // Refunds of a Stripe payment (src/server/payments/refunds.ts); the order keeps the gross.
      const refundedOf = (o: (typeof allOrders)[number]) =>
        n(isRecord(o.rawJson) ? (o.rawJson.refunded_amount as string | undefined) : 0);
      const invById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));

      const rows: ReportRow[] = list
        .sort((a, b) => (b.transactionDate ?? "").localeCompare(a.transactionDate ?? ""))
        .map((o) => {
          const inv = o.invoiceSourceId ? invById.get(o.invoiceSourceId) : undefined;
          const gross = n(o.amount);
          const refunded = refundedOf(o);
          const fee = n(o.feeAmount);
          const net = o.netAmount ? n(o.netAmount) : addMoney(gross, -fee, -refunded);
          return {
            label: (o.transactionDate ?? "").slice(0, 10),
            cells: [
              clientName(o.clientSourceId ?? inv?.clientSourceId),
              inv?.invoiceNumber ? `#${inv.invoiceNumber}` : (o.invoiceSourceId ?? "—"),
              o.gateway || "—",
              o.chargeId ?? "—",
              (o.status || "—").toUpperCase(),
              gross,
              refunded,
              fee,
              net,
            ],
            kind: "line",
          };
        });

      const totGross = sumMoney(list.map((o) => n(o.amount)));
      const totRefunded = sumMoney(list.map(refundedOf));
      const totFee = sumMoney(list.map((o) => n(o.feeAmount)));
      const totNet = sumMoney(
        list.map((o) =>
          o.netAmount ? n(o.netAmount) : addMoney(n(o.amount), -n(o.feeAmount), -refundedOf(o)),
        ),
      );
      if (list.length === 0) {
        rows.push({
          label: "No online payments in this period",
          cells: ["", "", "", "", "", "", "", "", ""],
          kind: "line",
        });
      }

      rows.push({
        label: `Total Online Payments (${currency})`,
        cells: ["", "", "", "", "", totGross, totRefunded, totFee, totNet],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Online Payments",
        subtitle: `Gateway Payouts & Transactions (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "invoice", label: "Invoice #" },
          { key: "gateway", label: "Gateway" },
          { key: "charge", label: "Charge ID" },
          { key: "status", label: "Status" },
          { key: "gross", label: "Gross", num: true },
          { key: "refunded", label: "Refunded", num: true },
          { key: "fee", label: "Fee", num: true },
          { key: "net", label: "Net", num: true },
        ],
        rows,
      };
    }

    case "mileage": {
      // FreshBooks' Mileage Tracking Report: every business trip in the period with its distance and
      // the amount it's worth at its rate (deductible or reimbursable), in the report currency.
      const trips = db
        .select()
        .from(mileageTrips)
        .all()
        .filter(
          (t) =>
            inRange(t.date, period.start, period.end) &&
            (t.currencyCode || baseCurrency).toUpperCase() === currency,
        )
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
      const people = new Map(
        db
          .select()
          .from(users)
          .all()
          .map((u) => [
            u.sourceId,
            [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email || "—",
          ]),
      );
      const distanceByUnit = new Map<string, number>();
      let totalMinor = 0;
      const rows: ReportRow[] = trips.map((t) => {
        const distance = Number(t.distance) || 0;
        distanceByUnit.set(
          t.unit,
          Math.round(((distanceByUnit.get(t.unit) ?? 0) + distance) * 100) / 100,
        );
        totalMinor += toMinor(n(t.amount));
        const route = [t.startLocation, t.endLocation].filter(Boolean).join(" → ");
        return {
          label: t.date,
          cells: [
            (t.staffSourceId && people.get(t.staffSourceId)) || "—",
            [t.purpose, route ? `(${route})` : ""].filter(Boolean).join(" ").slice(0, 90) || "—",
            t.clientSourceId ? clientName(t.clientSourceId) : "—",
            t.vehicle || "—",
            `${distance} ${t.unit}`,
            t.rateBreakdown || `${t.rate}/${t.unit}`,
            round2(n(t.amount)),
          ],
          kind: "line",
        };
      });
      if (trips.length === 0) {
        rows.push({
          label: "No trips in this currency in the selected period",
          cells: ["", "", "", "", "", "", 0],
          kind: "line",
        });
      }
      const distanceLabel =
        [...distanceByUnit].map(([unit, d]) => `${d} ${unit}`).join(" + ") || "0";
      rows.push({
        label: `Total (${currency})`,
        cells: [
          "",
          `${trips.length} trip${trips.length === 1 ? "" : "s"}`,
          "",
          "",
          distanceLabel,
          "",
          fromMinor(totalMinor),
        ],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: "Mileage Report",
        subtitle: `Business trips (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "driver", label: "Driver" },
          { key: "purpose", label: "Purpose / Route" },
          { key: "client", label: "Client" },
          { key: "vehicle", label: "Vehicle" },
          { key: "distance", label: "Distance", num: true },
          { key: "rate", label: "Rate", num: true },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Trips", value: trips.length },
          { label: "Distance", value: distanceLabel },
          { label: "Amount", value: fromMinor(totalMinor), isMoney: true },
        ],
        footnotes: [
          "Each trip is valued at the rate in effect on its date: its rate table in Expenses → Mileage → Rates (CRA, HMRC or IRS), or a custom rate. Each trip is also recorded as an expense.",
        ],
      };
    }

    case "time-entry-details":
    case "time-entry": {
      const allEntries = db.select().from(timeEntries).all().filter(entryVisible);
      const allProjects = getProjects();
      const allServices = db.select().from(services).all();
      const allTasks = db.select().from(tasks).all();

      const projById = new Map(allProjects.map((p) => [p.sourceId, p]));
      const srvById = new Map(allServices.map((s) => [s.sourceId, s]));
      const taskById = new Map(allTasks.map((t) => [t.sourceId, t]));
      const rates = timeRateResolver(db);
      const invoiced = invoicedValueByEntry(db);

      const entries = allEntries.filter((t) =>
        inRange(t.localStartedAt || t.startedAt, period.start, period.end),
      );

      let totalSeconds = 0;
      let totalValueMinor = 0;
      let unratedBillable = 0;

      const rows: ReportRow[] = entries
        .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))
        .map((t) => {
          const secs = t.duration ?? 0;
          totalSeconds += secs;
          const hrs = round2(secs / 3600);
          const proj = t.projectSourceId ? projById.get(t.projectSourceId) : undefined;
          const srv = t.serviceSourceId ? srvById.get(t.serviceSourceId) : undefined;
          const tsk = t.taskSourceId ? taskById.get(t.taskSourceId) : undefined;
          // Billed time is shown at what it was invoiced for; unbilled time at the shared rate rule.
          // Time on a flat-rate project has no hourly value (the fixed price covers it).
          const { rate, source } = rates.rateFor(t);
          const billedValue = t.billed ? invoiced.get(t.sourceId) : undefined;
          const val: number | string = !t.billable
            ? 0
            : billedValue !== undefined
              ? round2(billedValue)
              : source === "flat"
                ? "Flat rate"
                : rate > 0
                  ? timeEntryValue(secs, rate)
                  : "Rate not set";
          if (typeof val === "number") totalValueMinor += toMinor(val);
          else if (val === "Rate not set") unratedBillable += 1;

          return {
            label: (t.localStartedAt || t.startedAt || "").slice(0, 10),
            cells: [
              clientName(t.clientSourceId ?? proj?.clientSourceId),
              proj?.title ?? "General",
              srv?.name || tsk?.name || "—",
              (t.note ?? "—").slice(0, 70),
              t.billed ? "Billed" : t.billable ? "Billable" : "Non-Billable",
              `${hrs.toFixed(2)}h`,
              val,
            ],
            kind: "line",
          };
        });

      const totalHours = round2(totalSeconds / 3600);
      const totalValue = fromMinor(totalValueMinor);
      if (entries.length === 0) {
        rows.push({
          label: "No time logged in this period",
          cells: ["", "", "", "", "", "", ""],
          kind: "line",
        });
      }
      rows.push({
        label: `Total Time Logged (${currency})`,
        cells: [
          "",
          "",
          "",
          "",
          `${entries.length} entries`,
          `${totalHours.toFixed(2)}h`,
          totalValue,
        ],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Time Entry Details",
        subtitle: `Logged Time Entries (${currency})`,
        footnotes:
          unratedBillable > 0
            ? [
                `${unratedBillable} billable ${unratedBillable === 1 ? "entry has" : "entries have"} no hourly rate. Set a rate on the project, service or team member, or a default hourly rate in Settings.`,
              ]
            : undefined,
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "project", label: "Project" },
          { key: "service", label: "Service / Task" },
          { key: "note", label: "Notes" },
          { key: "status", label: "Status" },
          { key: "hours", label: "Hours", num: true },
          { key: "amount", label: "Billable Value", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Entries", value: entries.length },
          { label: "Total Hours", value: `${totalHours.toFixed(1)}h` },
          { label: "Billable Value", value: totalValue, isMoney: true },
        ],
      };
    }

    case "project-profitability":
    case "profitability-summary":
    case "profitability-details": {
      const allProjects = getProjects();
      const allEntries = db.select().from(timeEntries).all().filter(entryVisible);
      const periodExps = visible(db.select().from(expenses).all()).filter(
        (e) =>
          e.visibilityState !== 1 &&
          (e.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(e.date, period.start, period.end),
      );
      const periodInvs = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.currencyCode === currency &&
          !isDraftInvoice(i) &&
          inRange(i.createDate, period.start, period.end),
      );

      // Revenue attribution: an invoice's net (pre-tax) amount is split between projects
      // by the hours of the time entries billed on it. Invoice lines for a project's
      // expenses are attributed to that project too.
      const expenseProject = new Map<string, string>();
      for (const e of db
        .select({ sourceId: expenses.sourceId, projectSourceId: expenses.projectSourceId })
        .from(expenses)
        .all()) {
        if (e.projectSourceId) expenseProject.set(e.sourceId, e.projectSourceId);
      }
      const expenseLineByInvoice = new Map<
        string,
        Array<{ projectSourceId: string; net: number }>
      >();
      const seenInvoices = new Set(getInvoiceData().invoices.map((i) => i.sourceId));
      for (const l of db.select().from(invoiceLines).all()) {
        if (allowClient && !seenInvoices.has(l.invoiceSourceId)) continue;
        const pid = l.expenseSourceId ? expenseProject.get(l.expenseSourceId) : undefined;
        if (!pid) continue;
        const list = expenseLineByInvoice.get(l.invoiceSourceId) ?? [];
        list.push({ projectSourceId: pid, net: n(l.amount) });
        expenseLineByInvoice.set(l.invoiceSourceId, list);
      }
      const secondsByInvoiceProject = new Map<string, Map<string, number>>();
      for (const t of allEntries) {
        if (!t.invoiceSourceId || !t.projectSourceId) continue;
        const m = secondsByInvoiceProject.get(t.invoiceSourceId) ?? new Map<string, number>();
        m.set(t.projectSourceId, (m.get(t.projectSourceId) ?? 0) + (t.duration ?? 0));
        secondsByInvoiceProject.set(t.invoiceSourceId, m);
      }

      type ProjectRevenue = {
        invoiceSourceId: string;
        invoiceNumber: string | null;
        date: string;
        minor: number;
      };
      const revenueByProject = new Map<string, ProjectRevenue[]>();
      const addRevenue = (pid: string, inv: EnrichedInvoice, minor: number) => {
        if (minor === 0) return;
        const list = revenueByProject.get(pid) ?? [];
        list.push({
          invoiceSourceId: inv.sourceId,
          invoiceNumber: inv.invoiceNumber,
          date: (inv.createDate ?? "").slice(0, 10),
          minor,
        });
        revenueByProject.set(pid, list);
      };
      for (const inv of periodInvs) {
        let remainingMinor = toMinor(inv.netAmount);
        for (const el of expenseLineByInvoice.get(inv.sourceId) ?? []) {
          addRevenue(el.projectSourceId, inv, toMinor(el.net));
          remainingMinor -= toMinor(el.net);
        }
        const byProj = secondsByInvoiceProject.get(inv.sourceId);
        if (!byProj || remainingMinor <= 0) continue;
        const totalSecs = Array.from(byProj.values()).reduce((a, b) => a + b, 0);
        const entries = Array.from(byProj.entries());
        let allocated = 0;
        entries.forEach(([pid, secs], idx) => {
          const share =
            idx === entries.length - 1
              ? remainingMinor - allocated
              : totalSecs > 0
                ? Math.round((remainingMinor * secs) / totalSecs)
                : Math.round(remainingMinor / entries.length);
          allocated += share;
          addRevenue(pid, inv, share);
        });
      }

      const rows: ReportRow[] = [];
      let totSecs = 0;
      let totBilledMinor = 0;
      let totExpMinor = 0;
      const isDetails = type === "profitability-details";

      for (const p of allProjects) {
        const pEntries = allEntries.filter(
          (t) =>
            t.projectSourceId === p.sourceId &&
            inRange(t.localStartedAt || t.startedAt, period.start, period.end),
        );
        const secs = pEntries.reduce((s, t) => s + (t.duration ?? 0), 0);
        const pExps = periodExps.filter((e) => e.projectSourceId === p.sourceId);
        const expMinor = pExps.reduce((s, e) => s + toMinor(n(e.amount)), 0);
        const revenue = revenueByProject.get(p.sourceId) ?? [];
        const billedMinor = revenue.reduce((s, r) => s + r.minor, 0);
        if (secs === 0 && expMinor === 0 && billedMinor === 0) continue;
        const profitMinor = billedMinor - expMinor;
        const margin = billedMinor > 0 ? `${Math.round((profitMinor / billedMinor) * 100)}%` : "—";

        totSecs += secs;
        totBilledMinor += billedMinor;
        totExpMinor += expMinor;

        const hours = `${round2(secs / 3600).toFixed(1)}h`;
        if (isDetails) {
          rows.push({
            label: p.title ?? p.sourceId,
            cells: [clientName(p.clientSourceId), "", "", "", "", ""],
            kind: "section",
          });
          for (const r of revenue) {
            rows.push({
              label: r.date,
              cells: [
                r.invoiceNumber ? `Invoice #${r.invoiceNumber}` : "Invoice",
                "",
                fromMinor(r.minor),
                "",
                "",
                "",
              ],
              kind: "line",
              indent: true,
              href: `/invoices/${r.invoiceSourceId}`,
            });
          }
          for (const e of pExps) {
            rows.push({
              label: (e.date ?? "").slice(0, 10),
              cells: [e.vendor || e.notes || "Expense", "", "", n(e.amount), "", ""],
              kind: "line",
              indent: true,
              href: `/expenses/${e.sourceId}`,
            });
          }
          rows.push({
            label: `Total ${p.title ?? ""}`.trim(),
            cells: [
              "",
              hours,
              fromMinor(billedMinor),
              fromMinor(expMinor),
              fromMinor(profitMinor),
              margin,
            ],
            kind: "subtotal",
          });
        } else {
          rows.push({
            label: p.title ?? p.sourceId,
            cells: [
              clientName(p.clientSourceId),
              hours,
              fromMinor(billedMinor),
              fromMinor(expMinor),
              fromMinor(profitMinor),
              margin,
            ],
            kind: "line",
            clickable: true,
            href: `/projects/${p.sourceId}`,
          });
        }
      }

      if (rows.length === 0) {
        rows.push({
          label: "No project activity in this period",
          cells: ["", "", "", "", "", ""],
          kind: "line",
        });
      }
      const totProfitMinor = totBilledMinor - totExpMinor;
      rows.push({
        label: `Total Project Profitability (${currency})`,
        cells: [
          "",
          `${round2(totSecs / 3600).toFixed(1)}h`,
          fromMinor(totBilledMinor),
          fromMinor(totExpMinor),
          fromMinor(totProfitMinor),
          totBilledMinor > 0 ? `${Math.round((totProfitMinor / totBilledMinor) * 100)}%` : "—",
        ],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: isDetails ? "Profitability Details" : "Profitability Summary",
        subtitle: `Project Hours, Revenue & Margin (${currency})`,
        columns: [
          { key: "project", label: isDetails ? "Project / Date" : "Project" },
          { key: "client", label: isDetails ? "Client / Item" : "Client" },
          { key: "hours", label: "Logged Hours" },
          { key: "billed", label: "Invoiced Revenue", num: true },
          { key: "expenses", label: "Expenses", num: true },
          { key: "profit", label: "Net Profit", num: true },
          { key: "margin", label: "Margin %" },
        ],
        rows,
        footnotes: [
          "Revenue is the pre-tax amount of invoices dated in the period, split between projects by the hours of the time entries billed on each invoice. Invoices with no project time are not attributed to a project.",
          "Expenses are expenses dated in the period that are assigned to the project.",
        ],
      };
    }

    case "team-utilization": {
      const allUsers = db.select().from(users).all();
      const nameFor = (id: string | null): string => {
        if (!id) return "Unassigned";
        const u = allUsers.find((x) => x.sourceId === id || x.identityUuid === id);
        return (
          (u && ([u.firstName, u.lastName].filter(Boolean).join(" ") || u.email)) ||
          `Team member ${id}`
        );
      };
      const entries = db
        .select()
        .from(timeEntries)
        .all()
        .filter((t) => inRange(t.localStartedAt || t.startedAt, period.start, period.end));
      const byMember = new Map<string, { total: number; billable: number; billed: number }>();
      for (const t of entries) {
        const key = t.identitySourceId ?? "";
        const cur = byMember.get(key) ?? { total: 0, billable: 0, billed: 0 };
        const secs = t.duration ?? 0;
        cur.total += secs;
        if (t.billable) cur.billable += secs;
        if (t.billed) cur.billed += secs;
        byMember.set(key, cur);
      }
      const h = (secs: number) => `${round2(secs / 3600).toFixed(2)}h`;
      const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
      const rows: ReportRow[] = Array.from(byMember.entries())
        .sort((a, b) => b[1].total - a[1].total)
        .map(([id, m]) => ({
          label: nameFor(id || null),
          cells: [
            h(m.total),
            h(m.billable),
            h(m.total - m.billable),
            h(m.billed),
            pct(m.billable, m.total),
          ],
          kind: "line" as const,
        }));
      if (rows.length === 0) {
        rows.push({
          label: "No time logged in this period",
          cells: ["", "", "", "", ""],
          kind: "line",
        });
      }
      const tot = Array.from(byMember.values()).reduce(
        (a, m) => ({
          total: a.total + m.total,
          billable: a.billable + m.billable,
          billed: a.billed + m.billed,
        }),
        { total: 0, billable: 0, billed: 0 },
      );
      rows.push({
        label: "Total",
        cells: [
          h(tot.total),
          h(tot.billable),
          h(tot.total - tot.billable),
          h(tot.billed),
          pct(tot.billable, tot.total),
        ],
        kind: "total",
      });
      return {
        ...base,
        title: "Team Utilization",
        subtitle: "Logged time by team member",
        columns: [
          { key: "member", label: "Team Member" },
          { key: "total", label: "Total Hours" },
          { key: "billable", label: "Billable Hours" },
          { key: "nonbillable", label: "Non-Billable Hours" },
          { key: "billed", label: "Billed Hours" },
          { key: "util", label: "Billable %" },
        ],
        rows,
        footnotes: ["Billable % is billable hours as a share of all hours logged in the period."],
      };
    }

    case "retainer-summary": {
      const list = visible(db.select().from(retainers).all()).filter(
        (r) =>
          r.visibilityState !== 1 && (r.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const rows: ReportRow[] = [];
      let annualMinor = 0;
      for (const r of list) {
        const perYear = occurrencesPerYear(r.frequency);
        const amt = n(r.amount);
        const active = !/cancel|inactive|ended|archiv|paused/i.test(r.status ?? "");
        if (active) annualMinor += Math.round(toMinor(amt) * perYear);
        rows.push({
          label: r.title || clientName(r.clientSourceId),
          cells: [
            clientName(r.clientSourceId),
            frequencyLabel(r.frequency),
            r.status || "—",
            r.nextIssueDate || r.startDate || "—",
            amt,
            active ? round2(amt * perYear) : 0,
          ],
          kind: "line",
        });
      }
      if (rows.length === 0)
        rows.push({
          label: "No retainers in this currency",
          cells: ["", "", "", "", "", ""],
          kind: "line",
        });
      rows.push({
        label: `Total Annualized (${currency})`,
        cells: ["", "", "", "", "", fromMinor(annualMinor)],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: "Retainer Summary",
        subtitle: `Retainers (${currency})`,
        columns: [
          { key: "title", label: "Retainer" },
          { key: "client", label: "Client" },
          { key: "freq", label: "Frequency" },
          { key: "status", label: "Status" },
          { key: "next", label: "Next Issue" },
          { key: "amount", label: "Amount", num: true },
          { key: "annual", label: "Annualized", num: true },
        ],
        rows,
      };
    }

    case "recurring-revenue":
    case "recurring-revenue-details": {
      const profiles = visible(db.select().from(recurringProfiles).all()).filter(
        (p) =>
          p.visibilityState !== 1 &&
          (p.currencyCode || baseCurrency).toUpperCase() === currency &&
          !/cancel|inactive|ended|stopped|paused|disabled/i.test(p.status ?? "") &&
          // A profile counts when it was created on or before the end of the period.
          (!p.createDate || p.createDate.slice(0, 10) <= period.end),
      );
      const isDetails = type === "recurring-revenue-details";
      const rows: ReportRow[] = [];
      let annualMinor = 0;
      if (isDetails) {
        for (const p of profiles) {
          const perYear = occurrencesPerYear(p.frequency);
          const amt = n(p.amount);
          annualMinor += Math.round(toMinor(amt) * perYear);
          rows.push({
            label: clientName(p.clientSourceId),
            cells: [
              p.profileNumber || p.description || "—",
              frequencyLabel(p.frequency),
              p.nextDate || "—",
              amt,
              round2((amt * perYear) / 12),
              round2(amt * perYear),
            ],
            kind: "line",
          });
        }
      } else {
        const byClient = new Map<string, { count: number; annualMinor: number }>();
        for (const p of profiles) {
          const name = clientName(p.clientSourceId);
          const cur = byClient.get(name) ?? { count: 0, annualMinor: 0 };
          cur.count += 1;
          cur.annualMinor += Math.round(toMinor(n(p.amount)) * occurrencesPerYear(p.frequency));
          byClient.set(name, cur);
        }
        for (const [name, c] of Array.from(byClient.entries()).sort(
          (a, b) => b[1].annualMinor - a[1].annualMinor,
        )) {
          annualMinor += c.annualMinor;
          rows.push({
            label: name,
            cells: [
              `${c.count} profile${c.count === 1 ? "" : "s"}`,
              "",
              "",
              "",
              fromMinor(Math.round(c.annualMinor / 12)),
              fromMinor(c.annualMinor),
            ],
            kind: "line",
          });
        }
      }
      if (rows.length === 0)
        rows.push({
          label: "No active recurring invoice profiles in this currency",
          cells: ["", "", "", "", "", ""],
          kind: "line",
        });
      rows.push({
        label: `Total Recurring Revenue (${currency})`,
        cells: ["", "", "", "", fromMinor(Math.round(annualMinor / 12)), fromMinor(annualMinor)],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: isDetails ? "Recurring Revenue Details" : "Recurring Revenue Annual",
        subtitle: `Active recurring invoice profiles as of ${period.end} (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "profile", label: isDetails ? "Profile" : "Profiles" },
          { key: "freq", label: "Frequency" },
          { key: "next", label: "Next Issue" },
          { key: "amount", label: "Amount per Invoice", num: true },
          { key: "mrr", label: "Monthly", num: true },
          { key: "arr", label: "Annualized", num: true },
        ],
        rows,
        footnotes: [
          "Annualized revenue is each active profile's invoice amount multiplied by how often it is issued in a year.",
        ],
      };
    }

    case "bank-reconciliation":
    case "bank-reconciliation-summary": {
      const conns = db.select().from(bankConnections).all();
      const txs = db.select().from(bankTransactions).all();
      const filteredTxs = txs.filter(
        (t) => (t.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const activeTxs = filteredTxs.filter((t) => inRange(t.date, period.start, period.end));

      // Matched to an expense, or to a payment / other income / bill payment, or marked as a
      // transfer, owner's equity or loan (bank_transaction_matches).
      const otherMatches = new Map(
        db
          .select()
          .from(bankTransactionMatches)
          .all()
          .map((m) => [m.bankTransactionSourceId, m.matchType]),
      );
      const isMatched = (t: (typeof activeTxs)[number]) =>
        Boolean(t.matchedExpenseSourceId) || otherMatches.has(t.sourceId);
      const matchLabel = (t: (typeof activeTxs)[number]) =>
        t.matchedExpenseSourceId
          ? `Matched (expense #${t.matchedExpenseSourceId})`
          : otherMatches.has(t.sourceId)
            ? `Matched (${(otherMatches.get(t.sourceId) ?? "").replaceAll("_", " ")})`
            : "Unmatched";
      const matched = activeTxs.filter(isMatched);
      const unmatched = activeTxs.filter((t) => !isMatched(t));
      const matchedSum = sumMoney(matched.map((t) => n(t.amount)));
      const unmatchedSum = sumMoney(unmatched.map((t) => n(t.amount)));
      const totalSum = addMoney(matchedSum, unmatchedSum);

      const rows: ReportRow[] = [
        {
          label: "Summary by Reconciliation Status",
          cells: ["", "", "", ""],
          kind: "section",
        },
        {
          label: "Matched in the Books",
          cells: [`${matched.length} transactions`, "Matched", matchedSum, 0],
          kind: "line",
          indent: true,
          indentLevel: 1,
        },
        {
          label: "Unmatched / Needs Review",
          cells: [`${unmatched.length} transactions`, "Unmatched", 0, unmatchedSum],
          kind: "line",
          indent: true,
          indentLevel: 1,
        },
        {
          label: "Recent Bank Transactions",
          cells: ["", "", "", ""],
          kind: "section",
        },
        ...activeTxs
          .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
          .slice(0, 100)
          .map((t) => ({
            label: t.date ?? "",
            cells: [
              t.merchant || t.description || "Bank Transaction",
              matchLabel(t),
              isMatched(t) ? n(t.amount) : 0,
              isMatched(t) ? 0 : n(t.amount),
            ],
            kind: "line" as const,
            indent: true,
            indentLevel: 1 as const,
          })),
        {
          label: `Total Bank Transactions (${currency})`,
          cells: [`${activeTxs.length} total`, "", matchedSum, unmatchedSum],
          kind: "total",
          currencySuffix: true,
        },
      ];

      const conn =
        conns.find((c) => (c.currencyCode || baseCurrency).toUpperCase() === currency) ?? conns[0];
      const connLabel = conn
        ? [
            conn.institutionName,
            conn.accountName,
            conn.accountMask ? `•••• ${conn.accountMask}` : "",
          ]
            .filter(Boolean)
            .join(" · ")
        : "No bank accounts connected";

      return {
        ...base,
        title: "Bank Reconciliation Summary",
        subtitle: `${connLabel} — ${currency}${activeTxs.length === 0 ? " · No bank transactions in this period" : ""}`,
        columns: [
          { key: "date", label: "Date / Category" },
          { key: "merchant", label: "Merchant / Description" },
          { key: "status", label: "Status" },
          { key: "matched", label: "Matched Amount", num: true },
          { key: "unmatched", label: "Unmatched Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Bank Spend", value: totalSum, isMoney: true },
          { label: "Matched in Books", value: matchedSum, isMoney: true },
          { label: "Unmatched Balance", value: unmatchedSum, isMoney: true },
        ],
      };
    }

    case "audit-log": {
      const events = db.select().from(appEvents).all();
      const ests = db.select().from(estimates).all();
      const names = userNames(db);
      const auditTimeZone = loadReportBusinessInfo(db).timezone || "UTC";

      type AuditItem = {
        timestamp: string;
        action: string;
        entity: string;
        actor: string;
        details: string;
      };
      const items: AuditItem[] = [];

      // Newest first, so events in the same second keep their order after the sort below.
      for (const ev of [...events].reverse()) {
        // In the business's timezone, like the record history (#171).
        const timestamp = localDateTimeISO(ev.receivedAt ?? "", auditTimeZone);
        const actor = eventActor(ev.payloadJson, names);
        // A change to a financial record (#171): what kind, and each field's old and new value.
        const audit = readAudit(ev.payloadJson);
        if (audit) {
          const label = AUDIT_RESOURCE_LABELS[audit.resource] ?? audit.resource;
          items.push({
            timestamp,
            action: ev.type,
            entity: `${label} #${audit.sourceId} (${AUDIT_ACTION_LABELS[audit.action]})`,
            actor,
            details: describeAudit(audit),
          });
          continue;
        }
        let details = "";
        try {
          const p = (ev.payloadJson ?? {}) as Record<string, unknown>;
          details = JSON.stringify(p).slice(0, 90);
        } catch {
          details = String(ev.payloadJson ?? "");
        }
        items.push({ timestamp, action: ev.type, entity: ev.source, actor, details });
      }

      for (const est of ests) {
        const logs = Array.isArray(est.auditLogsJson)
          ? (est.auditLogsJson as Array<Record<string, unknown>>)
          : [];
        for (const l of logs) {
          const amtObj = (l.amount ?? {}) as Record<string, unknown>;
          const code = String(amtObj.code ?? l.currency_code ?? est.currencyCode ?? baseCurrency);
          const amt = n(amtObj.amount);
          items.push({
            timestamp: String(l.created_at ?? est.updatedAt ?? "").slice(0, 19),
            action: `Estimate ${String(l.event ?? "Updated")}`,
            entity: `Estimate #${est.estimateNumber ?? est.sourceId} (${est.organization || "Client"})`,
            actor: `User #${String(l.acting_userid ?? 1)}`,
            details: `Status: ${String(l.display_status ?? est.status)} · ${amt.toFixed(2)} ${code}`,
          });
        }
      }

      items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

      const rows: ReportRow[] = items.slice(0, 200).map((it) => ({
        label: it.timestamp,
        cells: [it.action, it.entity, it.actor, it.details],
        kind: "line",
      }));

      return {
        ...base,
        title: "Audit Log",
        subtitle: `System & Accounting Activity Log (${items.length} events recorded) · Times in ${auditTimeZone}`,
        columns: [
          { key: "time", label: "Timestamp" },
          { key: "action", label: "Event / Action" },
          { key: "entity", label: "Document / Resource" },
          { key: "actor", label: "User" },
          { key: "details", label: "Details" },
        ],
        rows,
      };
    }

    default:
      return {
        ...base,
        title: titleFromType(type),
        subtitle: "This report has no data for the selected period.",
        columns: [{ key: "label", label: "" }],
        rows: [],
      };
  }
}

function titleFromType(type: string): string {
  return type.replaceAll("-", " ").replaceAll(/\b\w/g, (c) => c.toUpperCase());
}
