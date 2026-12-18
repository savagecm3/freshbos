/**
 * Mileage rates and the money a trip is worth: shared by the server (which saves the trip and its
 * expense) and the trip form (which previews the amount). Plain code, safe for client and server.
 *
 * FreshBooks parity: FreshBooks' mileage tracking values business trips at the official allowance
 * rate for the business's country, in kilometres for Canada and miles for the US and UK
 * (support.freshbooks.com/hc/en-us/articles/360046621792). Freshbos ships those rates and lets
 * owners and admins edit them (Expenses → Mileage → Rates), since the authorities change them every
 * year. A trip can also use a custom rate.
 *
 * Sources for the built-in rates (checked December 2026):
 * - CRA: Finance Canada, "Government announces the 2026 automobile deduction limits and expense
 *   benefit rates for businesses" (canada.ca/en/department-finance/news/2026/01/...): 73¢/km for
 *   the first 5,000 km in the year and 67¢ after that (77¢ / 71¢ in the territories). 2025: 72¢ / 66¢.
 * - HMRC: "Expenses and benefits: business travel mileage for employees' own vehicles"
 *   (gov.uk/expenses-and-benefits-business-travel-mileage/rules-for-tax): cars and vans 55p a mile
 *   for the first 10,000 business miles in the tax year from 6 April 2026 (45p before), 25p after.
 * - IRS: "Standard mileage rates" (irs.gov/tax-professionals/standard-mileage-rates): 72.5¢ a mile
 *   for business from 1 January 2026 (Notice 2026-10) and 76¢ from 1 July 2026 (Announcement
 *   2026-11); 70¢ in 2025.
 */
import { formatMinor, lineAmountMinor, parseScaled } from "./money";

export type MileageUnit = "km" | "mi";

/** One period of a rate table: from `from` on, `rate` per unit, and `rateAfter` past `threshold` units in the year. */
export type MileageRatePeriod = {
  /** YYYY-MM-DD: the first date this period applies to. */
  from: string;
  /** Per unit, as a decimal string ("0.73"). */
  rate: string;
  /** Units driven in the (tax) year at `rate` before `rateAfter` applies; null for a flat rate. */
  threshold: number | null;
  rateAfter: string | null;
};

export type MileageRateTable = {
  /** Stable id stored on each trip. */
  id: string;
  /** Shown in the rate picker: "Canada (CRA)". */
  label: string;
  unit: MileageUnit;
  currency: string;
  /** MM-DD the year for `threshold` starts: 01-01 (calendar year) or 04-06 (UK tax year). */
  yearStart: string;
  /** Where the rates come from, shown next to them. */
  sourceUrl: string;
  periods: MileageRatePeriod[];
};

export const CUSTOM_RATE_ID = "custom";

/** The built-in rate tables. Owners and admins can edit the rates and add a period for a new year. */
export const DEFAULT_MILEAGE_RATES: MileageRateTable[] = [
  {
    id: "CA",
    label: "Canada (CRA)",
    unit: "km",
    currency: "CAD",
    yearStart: "01-01",
    sourceUrl:
      "https://www.canada.ca/en/department-finance/news/2026/01/government-announces-the-2026-automobile-deduction-limits-and-expense-benefit-rates-for-businesses.html",
    periods: [
      { from: "2025-01-01", rate: "0.72", threshold: 5000, rateAfter: "0.66" },
      { from: "2026-01-01", rate: "0.73", threshold: 5000, rateAfter: "0.67" },
    ],
  },
  {
    id: "CA-territories",
    label: "Canada, territories (CRA)",
    unit: "km",
    currency: "CAD",
    yearStart: "01-01",
    sourceUrl:
      "https://www.canada.ca/en/department-finance/news/2026/01/government-announces-the-2026-automobile-deduction-limits-and-expense-benefit-rates-for-businesses.html",
    periods: [
      { from: "2025-01-01", rate: "0.76", threshold: 5000, rateAfter: "0.70" },
      { from: "2026-01-01", rate: "0.77", threshold: 5000, rateAfter: "0.71" },
    ],
  },
  {
    id: "UK",
    label: "United Kingdom (HMRC)",
    unit: "mi",
    currency: "GBP",
    yearStart: "04-06",
    sourceUrl: "https://www.gov.uk/expenses-and-benefits-business-travel-mileage/rules-for-tax",
    periods: [
      { from: "2011-04-06", rate: "0.45", threshold: 10000, rateAfter: "0.25" },
      { from: "2026-04-06", rate: "0.55", threshold: 10000, rateAfter: "0.25" },
    ],
  },
  {
    id: "US",
    label: "United States (IRS)",
    unit: "mi",
    currency: "USD",
    yearStart: "01-01",
    sourceUrl: "https://www.irs.gov/tax-professionals/standard-mileage-rates",
    periods: [
      { from: "2025-01-01", rate: "0.70", threshold: null, rateAfter: null },
      { from: "2026-01-01", rate: "0.725", threshold: null, rateAfter: null },
      { from: "2026-07-01", rate: "0.76", threshold: null, rateAfter: null },
    ],
  },
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RATE_RE = /^\d{1,4}(\.\d{1,4})?$/;

export const UNIT_LABELS: Record<MileageUnit, string> = { km: "km", mi: "mi" };

/** The period of `table` in effect on `date`, or null before its first period. */
export function periodFor(table: MileageRateTable, date: string): MileageRatePeriod | null {
  let found: MileageRatePeriod | null = null;
  for (const p of [...table.periods].sort((a, b) => a.from.localeCompare(b.from))) {
    if (p.from <= date) found = p;
  }
  return found;
}

/** First day (YYYY-MM-DD) of the year `date` falls in, for a year that starts on `yearStart` (MM-DD). */
export function yearStartFor(yearStart: string, date: string): string {
  const year = Number(date.slice(0, 4));
  const start = `${year}-${yearStart}`;
  return date >= start ? start : `${year - 1}-${yearStart}`;
}

/** First day of the next such year: the end (exclusive) of the year `date` falls in. */
export function yearEndFor(yearStart: string, date: string): string {
  const start = yearStartFor(yearStart, date);
  return `${Number(start.slice(0, 4)) + 1}-${yearStart}`;
}

export type MileageCalculation = {
  /** Total, as a 2-decimal string. */
  amount: string;
  /** Rate per unit for the distance at the first rate ("0.73"). */
  rate: string;
  /** How the amount was worked out: "120 km × 0.73" or "100 km × 0.73 + 20 km × 0.67". */
  breakdown: string;
};

/** A distance with up to 2 decimals as written ("120", "12.5"). */
export function formatDistance(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * The amount a trip of `distance` units is worth at `period`'s rates, when `priorDistance` units
 * were already driven in the same year (the CRA and HMRC lower rate starts past a yearly threshold).
 * Rounded to the cent once, from exact decimals.
 */
export function mileageAmount(
  period: Pick<MileageRatePeriod, "rate" | "threshold" | "rateAfter">,
  distance: number,
  priorDistance: number,
  unit: MileageUnit,
): MileageCalculation {
  const parts: Array<{ distance: number; rate: string }> = [];
  if (period.threshold !== null && period.rateAfter !== null) {
    const firstLeft = Math.max(period.threshold - priorDistance, 0);
    const atFirst = Math.min(distance, firstLeft);
    const atAfter = Math.max(distance - atFirst, 0);
    if (atFirst > 0) parts.push({ distance: atFirst, rate: period.rate });
    if (atAfter > 0) parts.push({ distance: atAfter, rate: period.rateAfter });
  } else {
    parts.push({ distance, rate: period.rate });
  }
  if (parts.length === 0) parts.push({ distance: 0, rate: period.rate });
  // Exact: Σ distance × rate in 10^-6 units, rounded to the cent once.
  const micro = parts.reduce(
    (sum, p) => sum + BigInt(lineAmountMinor(formatDistance(p.distance), p.rate, 6)),
    0n,
  );
  const cents = (micro + (micro >= 0n ? 5000n : -5000n)) / 10000n;
  return {
    amount: formatMinor(cents, 2),
    rate: parts[0]!.rate,
    breakdown: parts
      .map((p) => `${formatDistance(p.distance)} ${UNIT_LABELS[unit]} × ${p.rate}`)
      .join(" + "),
  };
}

// ---------------------------------------------------------------------------
// Stored settings (Settings section "mileage")
// ---------------------------------------------------------------------------

export type MileageSettings = {
  /** The rate table new trips start with (a table id or "custom"). */
  defaultRateId: string;
  rates: MileageRateTable[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A rate written as a decimal per unit, or null when it isn't one. */
export function cleanRate(value: unknown): string | null {
  const text = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!RATE_RE.test(text)) return null;
  const scaled = parseScaled(text, 4);
  return scaled === null ? null : text;
}

/**
 * Checks rate tables sent by the Rates editor. Only the built-in tables exist (their label, unit,
 * currency and source are fixed); their periods are what can change. Throws a readable message.
 */
export function validateRatePeriods(periods: unknown, label: string): MileageRatePeriod[] {
  if (!Array.isArray(periods) || periods.length === 0)
    throw new Error(`${label}: add at least one rate period`);
  if (periods.length > 50) throw new Error(`${label}: too many rate periods`);
  const out: MileageRatePeriod[] = [];
  const seen = new Set<string>();
  for (const p of periods) {
    if (!isRecord(p)) throw new Error(`${label}: each period needs a start date and a rate`);
    const from = String(p.from ?? "").trim();
    if (!ISO_DATE.test(from)) throw new Error(`${label}: the start date must be YYYY-MM-DD`);
    if (seen.has(from)) throw new Error(`${label}: two periods start on ${from}`);
    seen.add(from);
    const rate = cleanRate(p.rate);
    if (!rate) throw new Error(`${label}: the rate must be a number such as 0.73`);
    const hasThreshold = p.threshold !== null && p.threshold !== undefined && p.threshold !== "";
    let threshold: number | null = null;
    let rateAfter: string | null = null;
    if (hasThreshold) {
      threshold = Number(p.threshold);
      if (!Number.isInteger(threshold) || threshold <= 0 || threshold > 1_000_000)
        throw new Error(`${label}: the threshold must be a whole number of units`);
      rateAfter = cleanRate(p.rateAfter);
      if (!rateAfter) throw new Error(`${label}: enter the rate after the threshold`);
    }
    out.push({ from, rate, threshold, rateAfter });
  }
  return out.sort((a, b) => a.from.localeCompare(b.from));
}

/** The settings with defaults filled in: every built-in table, edited periods where saved. */
export function resolveMileageSettings(stored: unknown): MileageSettings {
  const s = isRecord(stored) ? stored : {};
  const saved = new Map<string, unknown>();
  if (Array.isArray(s.rates)) {
    for (const r of s.rates) if (isRecord(r) && typeof r.id === "string") saved.set(r.id, r);
  }
  const rates = DEFAULT_MILEAGE_RATES.map((table) => {
    const edited = saved.get(table.id);
    if (!isRecord(edited)) return table;
    try {
      return { ...table, periods: validateRatePeriods(edited.periods, table.label) };
    } catch {
      return table;
    }
  });
  const ids = new Set([...rates.map((r) => r.id), CUSTOM_RATE_ID]);
  const defaultRateId =
    typeof s.defaultRateId === "string" && ids.has(s.defaultRateId) ? s.defaultRateId : "US";
  return { defaultRateId, rates };
}

/** The default rate table for a business in `country` (ISO code or name), when it has one. */
export function rateIdForCountry(country: string | null | undefined): string | null {
  const c = String(country ?? "")
    .trim()
    .toLowerCase();
  if (!c) return null;
  if (c === "ca" || c === "canada") return "CA";
  if (["gb", "uk", "united kingdom", "great britain", "england", "scotland", "wales"].includes(c))
    return "UK";
  if (["us", "usa", "united states", "united states of america"].includes(c)) return "US";
  return null;
}
