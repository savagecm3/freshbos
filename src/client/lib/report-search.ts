/**
 * URL search params of a report page, so the chosen period, method and currency survive a
 * reload, Back, and a copied link. Validated by the route's `validateSearch`.
 *
 *   /reports/profit-loss?preset=lastYear&method=cash
 *   /reports/profit-loss?start=2026-03-15&end=2026-08-20&currency=EUR
 *   /reports/balance-sheet?asOf=2026-03-25
 *   /reports/profit-loss?preset=thisYear&compare=previous-year
 */

export const REPORT_PRESETS = ["thisYear", "lastYear", "allTime"] as const;
export type ReportPreset = (typeof REPORT_PRESETS)[number];

export type ReportSearch = {
  /** A named period relative to today. Takes precedence over start/end. */
  preset?: ReportPreset | string;
  start?: string;
  end?: string;
  /** Point-in-time reports: balances as of this date. */
  asOf?: string;
  method?: "accrual" | "cash";
  currency?: string;
  /** Profit and Loss: compare with the previous period or the previous year. */
  compare?: ReportCompare;
};

export const REPORT_COMPARE = ["previous-period", "previous-year"] as const;
export type ReportCompare = (typeof REPORT_COMPARE)[number];

const CURRENCY = /^[A-Za-z]{3}$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function str(value: unknown, max = 40): string | undefined {
  if (typeof value === "number") value = String(value);
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v && v.length <= max ? v : undefined;
}

/** Keeps only well-formed params; anything else is dropped rather than rejected. */
export function validateReportSearch(search: Record<string, unknown>): ReportSearch {
  const out: ReportSearch = {};
  const preset = str(search.preset);
  // Named presets, plus a bare year ("2023").
  if (preset && ((REPORT_PRESETS as readonly string[]).includes(preset) || /^\d{4}$/.test(preset)))
    out.preset = preset;
  const start = str(search.start);
  if (start && isIsoDate(start)) out.start = start;
  const end = str(search.end);
  if (end && isIsoDate(end)) out.end = end;
  if (out.start && out.end && out.start > out.end) {
    delete out.start;
    delete out.end;
  }
  const asOf = str(search.asOf);
  if (asOf && isIsoDate(asOf)) out.asOf = asOf;
  const method = str(search.method);
  if (method === "cash" || method === "accrual") out.method = method;
  const currency = str(search.currency);
  if (currency && CURRENCY.test(currency)) out.currency = currency.toUpperCase();
  const compare = str(search.compare);
  if (compare && (REPORT_COMPARE as readonly string[]).includes(compare))
    out.compare = compare as ReportCompare;
  return out;
}

/** The date-range problem to show in the settings drawer, or null when the range is fine. */
export function reportRangeError(start: string, end: string): string | null {
  if (!isIsoDate(start)) return "Enter a valid start date.";
  if (!isIsoDate(end)) return "Enter a valid end date.";
  if (start > end) return "The start date must be on or before the end date.";
  return null;
}
