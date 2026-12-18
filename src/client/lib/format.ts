// Formatting + small data helpers shared across the UI.

/**
 * Defaults come from the business profile (see lib/business.ts); never hardcode a locale/currency at call sites.
 * Until the profile loads, the locale is the browser's and no currency is assumed (amounts render as plain numbers).
 */
function browserLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return typeof navigator !== "undefined" && navigator.language ? navigator.language : "en";
  }
}
let DEFAULT_LOCALE = "";
let DEFAULT_CURRENCY = "";
export function setFormatDefaults(opts: { locale?: string; currency?: string }) {
  if (opts.locale) DEFAULT_LOCALE = opts.locale;
  if (opts.currency) DEFAULT_CURRENCY = opts.currency;
}
/** Business base currency (ISO 4217), or "" when not configured/loaded yet. */
export function defaultCurrency() {
  return DEFAULT_CURRENCY;
}
export function defaultLocale() {
  return DEFAULT_LOCALE || browserLocale();
}

function plainNumber(n: number, digits: number, compact = false): string {
  try {
    return new Intl.NumberFormat(defaultLocale(), {
      minimumFractionDigits: compact ? 0 : digits,
      maximumFractionDigits: digits,
      notation: compact ? "compact" : "standard",
    }).format(n);
  } catch {
    return n.toFixed(digits);
  }
}

/** Money in the business locale, or in `locale` (e.g. a client's language on their documents). */
export function money(
  value: number | string | null | undefined,
  currency?: string,
  locale?: string,
): string {
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return "—";
  const code = currency || DEFAULT_CURRENCY;
  if (!code) return plainNumber(n, 2);
  try {
    return new Intl.NumberFormat(locale || defaultLocale(), {
      style: "currency",
      currency: code,
      maximumFractionDigits: 2,
    }).format(n);
  } catch {
    // Unknown/invalid currency code: show the number with the code rather than guessing a symbol.
    return `${plainNumber(n, 2)} ${code}`;
  }
}

/** A unit price (rate): like money(), but keeps up to 4 decimals (0.333 → "$0.333"), as stored. */
export function unitPrice(
  value: number | string | null | undefined,
  currency?: string,
  locale?: string,
): string {
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return "—";
  const code = currency || DEFAULT_CURRENCY;
  if (!code) return plainNumber(n, 2);
  try {
    return new Intl.NumberFormat(locale || defaultLocale(), {
      style: "currency",
      currency: code,
      maximumFractionDigits: 4,
    }).format(n);
  } catch {
    return `${plainNumber(n, 2)} ${code}`;
  }
}

/** Compact money for stat headlines, e.g. $91.7k */
export function moneyCompact(value: number | string | null | undefined, currency?: string): string {
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return "—";
  const code = currency || DEFAULT_CURRENCY;
  if (!code) return plainNumber(n, 1, true);
  try {
    return new Intl.NumberFormat(defaultLocale(), {
      style: "currency",
      currency: code,
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(n);
  } catch {
    return `${plainNumber(n, 1, true)} ${code}`;
  }
}

export function formatDate(value: string | null | undefined, locale?: string): string {
  if (!value) return "—";
  const d = new Date(value.includes("T") || value.includes(" ") ? value : `${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale || defaultLocale(), {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function formatDateShort(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value.includes("T") || value.includes(" ") ? value : `${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(defaultLocale(), {
    month: "2-digit",
    day: "2-digit",
    year: "numeric",
  });
}

/** Durations are stored in seconds for time entries. */
export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "0h 00m";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function fullName(first?: string | null, last?: string | null): string {
  return [first, last].filter(Boolean).join(" ").trim();
}

/** Pull a balance array of shape [{ amount: { amount, code } }] into a number. */
export function balanceAmount(raw: unknown): number {
  if (Array.isArray(raw) && raw.length > 0) {
    const first = raw[0] as { amount?: { amount?: string } };
    return Number(first?.amount?.amount ?? 0);
  }
  return 0;
}

/** Currency code of a balance array; falls back to the business currency (or the given fallback). */
export function balanceCurrency(raw: unknown, fallback: string = defaultCurrency()): string {
  if (Array.isArray(raw) && raw.length > 0) {
    const first = raw[0] as { amount?: { code?: string } };
    return first?.amount?.code ?? fallback;
  }
  return fallback;
}

export function titleCase(value: string): string {
  return value
    .replaceAll(/[_-]+/g, " ")
    .replaceAll(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll(/\b\w/g, (c) => c.toUpperCase());
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** A file size for people: "850 B", "12 KB", "3.4 MB". Empty for unknown sizes. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
