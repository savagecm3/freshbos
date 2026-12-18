// Locale, currency and calendar-date helpers for the document pages.
// Nothing here assumes a country, currency, locale or timezone: callers pass the business values
// (see useBusinessProfile / useToday in src/client/lib/business.ts).

import { DOCUMENT_LANGUAGES, DOCUMENT_LANGUAGE_NAMES } from "../../../shared/document-i18n";

export type CodeOption = { value: string; label: string };

/** Fallback when the runtime has no Intl.supportedValuesOf (older browsers / runtimes). */
const FALLBACK_CURRENCY_CODES = [
  "AED",
  "ARS",
  "AUD",
  "BDT",
  "BGN",
  "BRL",
  "CAD",
  "CHF",
  "CLP",
  "CNY",
  "COP",
  "CZK",
  "DKK",
  "EGP",
  "EUR",
  "GBP",
  "HKD",
  "HUF",
  "IDR",
  "ILS",
  "INR",
  "ISK",
  "JPY",
  "KES",
  "KRW",
  "MAD",
  "MXN",
  "MYR",
  "NGN",
  "NOK",
  "NZD",
  "PEN",
  "PHP",
  "PKR",
  "PLN",
  "QAR",
  "RON",
  "RSD",
  "SAR",
  "SEK",
  "SGD",
  "THB",
  "TRY",
  "TWD",
  "UAH",
  "USD",
  "VND",
  "ZAR",
];

function supportedValues(key: "currency"): string[] | null {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  try {
    return typeof intl.supportedValuesOf === "function" ? intl.supportedValuesOf(key) : null;
  } catch {
    return null;
  }
}

function displayName(type: "currency" | "language", code: string, locale?: string): string {
  try {
    const Dn = (
      Intl as unknown as {
        DisplayNames?: new (
          l: string[] | undefined,
          o: { type: string },
        ) => { of(c: string): string | undefined };
      }
    ).DisplayNames;
    if (!Dn) return code;
    return new Dn(locale ? [locale] : undefined, { type }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Every ISO 4217 currency the runtime knows, labelled "EUR — Euro". Extra codes (e.g. a document's
 * existing currency) are always included so an unusual saved value never disappears from a select.
 */
export function currencyOptions(
  extra: Array<string | null | undefined> = [],
  locale?: string,
): CodeOption[] {
  const codes = new Set(
    (supportedValues("currency") ?? FALLBACK_CURRENCY_CODES).map((c) => c.toUpperCase()),
  );
  for (const c of extra) if (c && /^[A-Za-z]{3}$/.test(c)) codes.add(c.toUpperCase());
  return [...codes]
    .sort()
    .map((value) => ({ value, label: `${value} — ${displayName("currency", value, locale)}` }));
}

/**
 * Languages a client's documents can be written in, labelled in their own language ("Français").
 * Value is the language code. A saved value outside the list (e.g. from an import) stays selectable.
 */
export function languageOptions(extra: Array<string | null | undefined> = []): CodeOption[] {
  const options: CodeOption[] = DOCUMENT_LANGUAGES.map((value) => ({
    value,
    label: DOCUMENT_LANGUAGE_NAMES[value],
  }));
  for (const c of extra) {
    if (c && !options.some((o) => o.value === c))
      options.push({ value: c, label: displayName("language", c, c) || c });
  }
  return options.sort((a, b) => a.label.localeCompare(b.label));
}

/** Money rounded to whole units for KPI headlines, in the given locale and currency. */
export function formatMoneyWhole(value: number, currency: string, locale?: string): string {
  const n = Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: 0,
      minimumFractionDigits: 0,
    }).format(n);
  } catch {
    return `${Math.round(n).toLocaleString(locale)} ${currency}`;
  }
}

/** Sum amounts grouped by currency code (upper-cased). Use for multi-currency KPIs instead of fixed buckets. */
export function sumByCurrency<T>(
  rows: T[],
  currencyOf: (r: T) => string,
  amountOf: (r: T) => number,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    const cur = currencyOf(r).toUpperCase();
    const v = amountOf(r);
    if (!Number.isFinite(v)) continue;
    out.set(cur, Math.round(((out.get(cur) ?? 0) + v) * 100) / 100);
  }
  return out;
}

// ---- Calendar dates (YYYY-MM-DD), compared as days, never as timestamps --------------------------

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** Day number (days since 1970-01-01) of a YYYY-MM-DD string, or null when it isn't a date. */
export function dayNumber(date: string | null | undefined): number | null {
  const m = ISO_DATE.exec(String(date ?? ""));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : Math.floor(t / 86_400_000);
}

/** Whole calendar days a due date is past `today` (both YYYY-MM-DD). 0 when not overdue. */
export function daysPastDue(dueDate: string | null | undefined, today: string): number {
  const due = dayNumber(dueDate);
  const now = dayNumber(today);
  if (due == null || now == null) return 0;
  return Math.max(0, now - due);
}

/** Add calendar days to a YYYY-MM-DD date. */
export function addDaysISO(date: string, days: number): string {
  const n = dayNumber(date);
  if (n == null) return date;
  return new Date((n + days) * 86_400_000).toISOString().slice(0, 10);
}

/** Calendar days between two YYYY-MM-DD dates (b - a), or null when either is missing. */
export function daysBetween(
  a: string | null | undefined,
  b: string | null | undefined,
): number | null {
  const x = dayNumber(a);
  const y = dayNumber(b);
  return x == null || y == null ? null : y - x;
}
