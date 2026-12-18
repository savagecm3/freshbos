// Pure helpers for the dashboard widgets. No hardcoded currencies, years or scales.
import { fiscalYearOf, fiscalYearRange } from "../../../shared/fiscal-year";

/** Distinct, upper-cased ISO currency codes, always including the base currency first. */
export function currenciesInUse(
  base: string,
  ...lists: Array<Array<string | null | undefined>>
): string[] {
  const set = new Set<string>();
  for (const list of lists) for (const c of list) if (c) set.add(c.toUpperCase());
  set.delete(base.toUpperCase());
  return [base.toUpperCase(), ...Array.from(set).sort()];
}

/** Years (descending) that appear in the given ISO dates, always including the current year. */
export function yearsInData(
  currentYear: string,
  ...lists: Array<Array<string | null | undefined>>
): string[] {
  return fiscalYearsInData(currentYear, 1, ...lists);
}

/** Fiscal years (by the year they start in, descending) that contain the given ISO dates, always including the current one. */
export function fiscalYearsInData(
  currentYear: string,
  startMonth: number,
  ...lists: Array<Array<string | null | undefined>>
): string[] {
  const set = new Set<string>([currentYear]);
  for (const list of lists) {
    for (const d of list) {
      if (d && /^\d{4}-\d{2}/.test(d)) set.add(String(fiscalYearOf(d.slice(0, 10), startMonth)));
    }
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a));
}

/** A "nice" axis maximum (1, 2, 2.5, 5 × 10^n) at or above `value`. */
export function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  const base = 10 ** exp;
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * base >= value) return step * base;
  }
  return 10 * base;
}

/** Evenly spaced axis ticks from 0 to a nice maximum above `max`. */
export function niceTicks(max: number, count = 4): { max: number; ticks: number[] } {
  const niceMax = niceCeil(max);
  const step = niceMax / count;
  return { max: niceMax, ticks: Array.from({ length: count + 1 }, (_, i) => i * step) };
}

/** Short axis label in the given locale: 0, 500, 1.5K, 20K, 1.2M ... */
export function compactNumber(value: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(
      value,
    );
  } catch {
    return String(Math.round(value));
  }
}

/** Whole-unit money in the business locale. */
export function moneyWhole(value: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `${Math.round(value).toLocaleString()} ${currency}`;
  }
}

/** Whole days between two ISO calendar dates (b - a). Compares plain dates, no timezones. */
export function daysBetween(a: string, b: string): number {
  const toUtc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

/** Start/end of a period value: a 4-digit (fiscal) year or "all". */
export function periodRange(period: string, startMonth = 1): { start: string; end: string } | null {
  if (/^\d{4}$/.test(period)) return fiscalYearRange(period, startMonth);
  return null;
}

export function inPeriod(date: string | null | undefined, period: string, startMonth = 1): boolean {
  const r = periodRange(period, startMonth);
  if (!r) return true;
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= r.start && d <= r.end;
}

const HIDDEN_WIDGETS_KEY = "freshbos:dashboard:hidden-widgets";

/** Dashboard widget visibility saved in this browser (empty when nothing is saved). */
export function loadHiddenWidgets(): Record<string, boolean> {
  try {
    const raw =
      typeof localStorage !== "undefined" ? localStorage.getItem(HIDDEN_WIDGETS_KEY) : null;
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, v === true]),
    );
  } catch {
    return {};
  }
}

export function saveHiddenWidgets(hidden: Record<string, boolean>): void {
  try {
    localStorage.setItem(HIDDEN_WIDGETS_KEY, JSON.stringify(hidden));
  } catch {
    // Storage can be unavailable (private mode, quota); the preference just isn't kept.
  }
}
