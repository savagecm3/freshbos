/**
 * Fiscal year helpers shared by the server (reports, dashboard aggregate) and the client (dashboard).
 *
 * A fiscal year is identified by the calendar year it STARTS in: with a June 30 year end,
 * fiscal year 2026 runs Jul 1, 2026 to Jun 30, 2027. With the default December 31 year end it is
 * the calendar year.
 */

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/**
 * Month (1-12) a fiscal year END falls in, from any stored form: "June 30" / "Jun 30" / "June",
 * "06", "6", "06-30", "2026-06-30". Null when it can't be read.
 */
export function parseFiscalYearEndMonth(value: unknown): number | null {
  const v = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!v) return null;
  const numeric = /^(?:\d{4}-)?(\d{1,2})(?:-\d{1,2})?$/.exec(v);
  if (numeric) {
    const m = Number(numeric[1]);
    return m >= 1 && m <= 12 ? m : null;
  }
  const named = /^([a-z]+)\.?(?:\s+\d{1,2})?$/.exec(v);
  if (named && named[1].length >= 3) {
    const idx = MONTHS.findIndex((m) => m.startsWith(named[1]));
    if (idx >= 0) return idx + 1;
  }
  return null;
}

/** Day of the month in a fiscal year end ("June 30" → 30, "06-30" → 30), or null. */
export function parseFiscalYearEndDay(value: unknown): number | null {
  const v = String(value ?? "").trim();
  const m = /^(?:\d{4}-)?\d{1,2}-(\d{1,2})$/.exec(v) ?? /^[A-Za-z]+\.?\s+(\d{1,2})$/.exec(v);
  if (!m) return null;
  const d = Number(m[1]);
  return d >= 1 && d <= 31 ? d : null;
}

/** Month (1-12) the fiscal year starts in, given its end month. */
export function fiscalStartMonthFromEnd(endMonth: number | null | undefined): number {
  if (!endMonth || endMonth < 1 || endMonth > 12) return 1;
  return (endMonth % 12) + 1;
}

/** The fiscal year (identified by its start year) that contains `date` (YYYY-MM-DD). */
export function fiscalYearOf(date: string, startMonth = 1): number {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  return startMonth > 1 && m < startMonth ? y - 1 : y;
}

/** First and last day of fiscal year `year` (YYYY-MM-DD). */
export function fiscalYearRange(
  year: number | string,
  startMonth = 1,
): { start: string; end: string } {
  const y = Number(year);
  const sm = startMonth >= 1 && startMonth <= 12 ? startMonth : 1;
  const endYear = sm === 1 ? y : y + 1;
  const endMonth = sm === 1 ? 12 : sm - 1;
  const lastDay = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
  return {
    start: `${y}-${String(sm).padStart(2, "0")}-01`,
    end: `${endYear}-${String(endMonth).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
  };
}

const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The twelve month labels of a fiscal year in order ("Jul", "Aug", ... "Jun"). */
export function fiscalMonthLabels(startMonth = 1): string[] {
  const sm = startMonth >= 1 && startMonth <= 12 ? startMonth : 1;
  return Array.from({ length: 12 }, (_, i) => SHORT[(sm - 1 + i) % 12]);
}

/** Short name of fiscal year `year`: "2026" for a calendar fiscal year, otherwise "2026–27". */
export function fiscalYearLabel(year: number | string, startMonth = 1): string {
  const y = Number(year);
  if (!(startMonth > 1 && startMonth <= 12)) return String(y);
  return `${y}–${String((y + 1) % 100).padStart(2, "0")}`;
}
