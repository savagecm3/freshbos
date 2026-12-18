/**
 * URL search params of the /invoices list, so filters can be linked to (the dashboard's
 * outstanding and aging widgets) and survive a reload. Validated by the route's `validateSearch`.
 *
 *   /invoices?bucket=overdue&currency=EUR
 *   /invoices?aging=31-60&currency=EUR
 *   /invoices?status=draft&client=<clientSourceId>&from=2026-01-01&to=2026-03-31
 */

export const INVOICE_BUCKETS = ["overdue", "outstanding", "draft"] as const;
export type InvoiceBucket = (typeof INVOICE_BUCKETS)[number];

/** Days-overdue ranges shared by the dashboard's aging widget and the invoices filter. */
export const AGING_RANGES = [
  { key: "1-30", label: "1-30 Days", min: 1, max: 30 },
  { key: "31-60", label: "31-60 Days", min: 31, max: 60 },
  { key: "61-90", label: "61-90 Days", min: 61, max: 90 },
  { key: "91+", label: "91+ Days", min: 91, max: Number.POSITIVE_INFINITY },
] as const;
export type AgingKey = (typeof AGING_RANGES)[number]["key"];

export type InvoiceListSearch = {
  /** KPI bucket. Scoped to `currency` (the KPI currency). */
  bucket?: InvoiceBucket;
  /** Outstanding invoices that are this many days past due. Scoped to `currency`. */
  aging?: AgingKey;
  /** ISO 4217 code of the KPI currency. Defaults to the business currency. */
  currency?: string;
  /** Display status, e.g. "overdue", "paid", "draft". */
  status?: string;
  /** Client source id. */
  client?: string;
  /** Created on or after (YYYY-MM-DD). */
  from?: string;
  /** Created on or before (YYYY-MM-DD). */
  to?: string;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Za-z]{3}$/;

function str(value: unknown, max = 100): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

/** Keeps only well-formed params; anything else is dropped rather than rejected. */
export function validateInvoiceListSearch(search: Record<string, unknown>): InvoiceListSearch {
  const out: InvoiceListSearch = {};
  const bucket = str(search.bucket);
  if (bucket && (INVOICE_BUCKETS as readonly string[]).includes(bucket))
    out.bucket = bucket as InvoiceBucket;
  const aging = str(search.aging);
  if (aging && AGING_RANGES.some((r) => r.key === aging)) out.aging = aging as AgingKey;
  const currency = str(search.currency);
  if (currency && CURRENCY.test(currency)) out.currency = currency.toUpperCase();
  const status = str(search.status, 40);
  if (status) out.status = status.toLowerCase();
  const client = str(search.client);
  if (client) out.client = client;
  const from = str(search.from);
  if (from && ISO_DATE.test(from)) out.from = from;
  const to = str(search.to);
  if (to && ISO_DATE.test(to)) out.to = to;
  return out;
}

/** The aging range a number of days overdue falls in, or null when it is not overdue. */
export function agingRangeFor(daysOverdue: number): AgingKey | null {
  if (!(daysOverdue > 0)) return null;
  return AGING_RANGES.find((r) => daysOverdue >= r.min && daysOverdue <= r.max)?.key ?? null;
}
