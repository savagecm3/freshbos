// Locale-neutral option lists for settings forms, derived from the runtime's Intl data.
import type { Option } from "../../components/inputs";

type IntlWithSupported = typeof Intl & { supportedValuesOf?: (key: string) => string[] };

/** The browser's IANA time zone, used as a neutral default on a fresh install. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The browser's locale, used as a neutral default on a fresh install. */
export function browserLocale(): string {
  if (typeof navigator !== "undefined" && navigator.language) return navigator.language;
  return "en";
}

function withCurrent(list: string[], current?: string): string[] {
  if (current && !list.includes(current)) return [current, ...list];
  return list;
}

let tzCache: string[] | null = null;
export function timeZoneOptions(current?: string): Option[] {
  if (!tzCache) {
    const supported = (Intl as IntlWithSupported).supportedValuesOf?.("timeZone") ?? [];
    tzCache = supported.length ? [...supported] : [browserTimeZone()];
    if (!tzCache.includes("UTC")) tzCache.push("UTC");
  }
  return withCurrent(tzCache, current).map((v) => ({ value: v, label: v.replaceAll("_", " ") }));
}

let currencyCache: string[] | null = null;
export function currencyOptions(current?: string): Option[] {
  if (!currencyCache) {
    const supported = (Intl as IntlWithSupported).supportedValuesOf?.("currency") ?? [];
    currencyCache = supported.length
      ? [...supported]
      : ["AUD", "CAD", "CHF", "EUR", "GBP", "JPY", "NZD", "USD"];
  }
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([browserLocale()], { type: "currency" });
  } catch {
    names = null;
  }
  return withCurrent(currencyCache, current).map((code) => {
    const name = names?.of(code);
    return { value: code, label: name && name !== code ? `${code} — ${name}` : code };
  });
}

let regionCache: Array<{ code: string; name: string }> | null = null;
function regions(): Array<{ code: string; name: string }> {
  if (regionCache) return regionCache;
  const out: Array<{ code: string; name: string }> = [];
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([browserLocale()], { type: "region", fallback: "code" });
  } catch {
    names = null;
  }
  if (names) {
    const A = "A".charCodeAt(0);
    for (let i = 0; i < 26; i++) {
      for (let j = 0; j < 26; j++) {
        const code = String.fromCharCode(A + i) + String.fromCharCode(A + j);
        const name = names.of(code);
        // Unknown / private-use codes come back as the code itself.
        if (name && name !== code && !/^[A-Z]{2}$/.test(name)) out.push({ code, name });
      }
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  regionCache = out;
  return out;
}

/** ISO 3166-1 alpha-2 country options, labelled in the browser language. */
export function countryOptions(current?: string): Option[] {
  const list = regions().map((r) => ({ value: r.code, label: r.name }));
  if (current && !list.some((o) => o.value === current))
    list.unshift({ value: current, label: current });
  return list;
}

/** Accept either an ISO code or a legacy full country name ("Canada") and return the ISO code when possible. */
export function normalizeCountry(value: string): string {
  const v = value.trim();
  if (!v) return "";
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase();
  const match = regions().find((r) => r.name.toLowerCase() === v.toLowerCase());
  if (match) return match.code;
  const aliases: Record<string, string> = { "united states of america": "US", usa: "US", uk: "GB" };
  return aliases[v.toLowerCase()] ?? v;
}

export const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Split a stored fiscal year end ("December 31", or legacy "12-31") into a month name and day. */
export function parseFiscalYearEnd(value: string): { month: string; day: number } {
  const v = value.trim();
  const iso = /^(\d{1,2})-(\d{1,2})$/.exec(v);
  if (iso) {
    const m = Math.min(Math.max(Number(iso[1]), 1), 12) - 1;
    return { month: MONTHS[m], day: Math.min(Math.max(Number(iso[2]), 1), MONTH_DAYS[m]) };
  }
  const named = /^([A-Za-z]+)\s+(\d{1,2})$/.exec(v);
  const idx = named ? MONTHS.findIndex((m) => m.toLowerCase() === named[1].toLowerCase()) : -1;
  if (named && idx >= 0)
    return { month: MONTHS[idx], day: Math.min(Math.max(Number(named[2]), 1), MONTH_DAYS[idx]) };
  return { month: "December", day: 31 };
}

export const fiscalMonthOptions = (): Option[] => MONTHS.map((m) => ({ value: m, label: m }));

/** Day choices for a fiscal year-end month (any day of the month). */
export function fiscalDayOptions(month: string): Option[] {
  const idx = Math.max(MONTHS.indexOf(month), 0);
  return Array.from({ length: MONTH_DAYS[idx] }, (_, i) => ({
    value: String(i + 1),
    label: String(i + 1),
  }));
}

export const isValidHex = (v: string) => /^#[0-9a-fA-F]{6}$/.test(v);
/**
 * The documents' default accent colour (Settings → Brand). A hex value: it's stored, validated and
 * drawn into PDFs, so it can't be the app theme's CSS variable.
 */
export const DEFAULT_ACCENT = "#0075dd";
export const isValidEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
