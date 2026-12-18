/**
 * Tax on vendor bills (#160). A bill keeps its subtotal and tax separately, the way FreshBooks
 * does: each line has up to two taxes (`tax_name1`, `tax_percent1`, `tax_amount1`, ...) and the
 * bill has `tax_amount` and `total_amount`. Bills entered in Freshbos store the same shape in
 * their raw JSON, so bills imported from FreshBooks and bills made here are read the same way.
 *
 * The bill posts like a paid expense: the cost to the expense account, the recoverable tax to
 * Sales Taxes, and the total to Accounts Payable. Which taxes are recoverable, and the tax lines
 * the ledger and the Sales Tax Summary share, come from src/server/repositories/tax-lines.ts.
 */
import type { DatabaseClient } from "../../db/client";
import { billPayments, bills } from "../../db/schema";
import { parseMinor, percentOfMinor } from "../../shared/money";
import type { TaxRules } from "./account-mapping";
import { allocateCash } from "./cash-allocation";
import type { CashDocument, CashEntry, CashStep } from "./cash-allocation";

export type BillTax = { name: string; percent: string | null; amountMinor: number };

type JsonRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is JsonRecord =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A FreshBooks money value (`{ amount, code }`), a decimal string or a number, in minor units. */
function moneyMinor(value: unknown): number {
  const v = isRecord(value) ? value.amount : value;
  if (v === undefined || v === null || v === "") return 0;
  const minor = parseMinor(typeof v === "number" ? String(v) : (v as string));
  return Number.isFinite(minor) ? minor : 0;
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function asRecord(raw: unknown): JsonRecord {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * The taxes on a bill, by tax name, from its lines (FreshBooks' shape). A bill with a tax total
 * but no named line taxes keeps that total as one unnamed "Tax".
 */
export function billTaxes(rawJson: unknown): BillTax[] {
  const raw = asRecord(rawJson);
  const byName = new Map<string, BillTax>();
  const add = (name: unknown, percent: unknown, amount: unknown) => {
    const minor = moneyMinor(amount);
    if (minor === 0) return;
    const key = text(name) ?? "Tax";
    const prev = byName.get(key);
    if (prev) prev.amountMinor += minor;
    else byName.set(key, { name: key, percent: text(percent), amountMinor: minor });
  };
  const lines = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  for (const l of lines) {
    for (const i of [1, 2]) {
      add(
        l[`tax_name${i}`] ?? l[`taxName${i}`],
        l[`tax_percent${i}`] ?? l[`taxPercent${i}`],
        l[`tax_amount${i}`] ?? l[`taxAmount${i}`],
      );
    }
  }
  if (byName.size === 0) add(null, null, raw.tax_amount ?? raw.taxAmount);
  return [...byName.values()];
}

/** The bill's total tax, in minor units. */
export function billTaxMinor(rawJson: unknown): number {
  return billTaxes(rawJson).reduce((s, t) => s + t.amountMinor, 0);
}

export type ConfiguredTax = { name: string | null; amount: string | null };

/**
 * Which tax a new bill's tax amount is (#160). The tax named in the request wins (its rate comes
 * from Settings → Taxes when not sent). Without a name, the configured tax whose rate on the
 * subtotal gives exactly this amount is used, or the only tax there is. With no taxes set up the
 * amount is kept as an unnamed "Tax". Otherwise the request must say which tax: `choices` lists them.
 */
export function pickBillTax(
  configured: ConfiguredTax[],
  subtotalMinor: number,
  taxMinor: number,
  requested: { name: string | null; percent: string | null },
): { name: string; percent: string | null } | { choices: string[] } {
  const named = configured.filter((t): t is { name: string; amount: string | null } =>
    Boolean(t.name?.trim()),
  );
  if (requested.name) {
    const def = named.find((t) => t.name.trim().toLowerCase() === requested.name!.toLowerCase());
    return {
      name: def?.name.trim() ?? requested.name,
      percent: requested.percent ?? def?.amount ?? null,
    };
  }
  if (named.length === 0) return { name: "Tax", percent: requested.percent };
  const matches = named.filter((t) => percentOfMinor(subtotalMinor, t.amount) === taxMinor);
  const pick = matches.length === 1 ? matches[0] : named.length === 1 ? named[0] : undefined;
  if (pick) return { name: pick.name.trim(), percent: requested.percent ?? pick.amount };
  return { choices: (matches.length > 1 ? matches : named).map((t) => t.name.trim()) };
}

/**
 * Cash-basis allocation of bill payments (#160, #172). Each bill's payments, in date order, share
 * out its cost (total less recoverable tax) and its recoverable tax in whole cents
 * (src/server/repositories/cash-allocation.ts), so a payment counts only its cost as an expense
 * and a fully paid bill carries exactly its cost and tax. Tax that isn't recoverable (the tax's
 * own Recoverable setting, else the business-wide one) is part of the cost. A payment with no
 * known bill is all cost. Deleted payments are left out.
 */
export function allocateBillCash(
  db: DatabaseClient,
  rules: TaxRules,
): { byBill: Map<string, CashDocument>; byPayment: Map<string, CashStep> } {
  const totals = new Map<string, { grossMinor: number; netMinor: number }>();
  for (const b of db
    .select({
      sourceId: bills.sourceId,
      amount: bills.amount,
      issueDate: bills.issueDate,
      rawJson: bills.rawJson,
    })
    .from(bills)
    .all()) {
    const grossMinor = parseMinor(b.amount);
    const recoverableMinor = billTaxes(b.rawJson)
      .filter((t) => rules.recoverable(t.name, b.issueDate))
      .reduce((s, t) => s + t.amountMinor, 0);
    totals.set(b.sourceId, { grossMinor, netMinor: grossMinor - recoverableMinor });
  }
  const grouped = new Map<string, CashEntry[]>();
  const byPayment = new Map<string, CashStep>();
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1) continue;
    const entry = { id: p.sourceId, date: day(p.date), amountMinor: parseMinor(p.amount) };
    if (!Number.isFinite(entry.amountMinor)) entry.amountMinor = 0;
    if (!p.billSourceId || !totals.has(p.billSourceId)) {
      byPayment.set(p.sourceId, allocateCash(0, 0, [entry]).steps[0]);
      continue;
    }
    const list = grouped.get(p.billSourceId) ?? [];
    list.push(entry);
    grouped.set(p.billSourceId, list);
  }
  const byBill = new Map<string, CashDocument>();
  for (const [billId, list] of grouped) {
    const t = totals.get(billId)!;
    const doc = allocateCash(t.grossMinor, t.netMinor, list);
    byBill.set(billId, doc);
    for (const step of doc.steps) byPayment.set(step.id, step);
  }
  return { byBill, byPayment };
}

const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);

/** Bills that are in the books: not deleted, not drafts, with an issue date (as the ledger posts them). */
function postedBills(db: DatabaseClient, currency: string, baseCurrency: string) {
  return db
    .select()
    .from(bills)
    .all()
    .filter(
      (b) =>
        b.visibilityState !== 1 &&
        Boolean(b.issueDate) &&
        (b.status ?? "").toLowerCase() !== "draft" &&
        (b.currencyCode || baseCurrency).toUpperCase() === currency,
    );
}

/** Bill payments (not deleted) by bill, dated on or before `end` and, when given, on or after `start`. */
function paidMinorByBill(db: DatabaseClient, end: string, start?: string): Map<string, number> {
  const paid = new Map<string, number>();
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1 || !p.billSourceId || !p.date) continue;
    const d = day(p.date);
    if (d > end || (start && d < start)) continue;
    paid.set(p.billSourceId, (paid.get(p.billSourceId) ?? 0) + parseMinor(p.amount));
  }
  return paid;
}

/**
 * What each bill still owed at the end of `asOf` (#158): bills issued on or before that day, less
 * the payments dated on or before it. Payments or bills dated later don't change an earlier report,
 * so Accounts Payable Aging agrees with Accounts Payable on the trial balance at any date.
 */
export function billsOutstandingAsOf(
  db: DatabaseClient,
  currency: string,
  baseCurrency: string,
  asOf: string,
): Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> {
  const paid = paidMinorByBill(db, asOf);
  const out: Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> = [];
  for (const b of postedBills(db, currency, baseCurrency)) {
    if (day(b.issueDate) > asOf) continue;
    const outstandingMinor = parseMinor(b.amount) - (paid.get(b.sourceId) ?? 0);
    if (outstandingMinor > 0) out.push({ bill: b, outstandingMinor });
  }
  return out;
}
