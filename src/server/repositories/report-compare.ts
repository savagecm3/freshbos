/**
 * Profit and Loss compared with an earlier period, side by side (FreshBooks: Profit and Loss →
 * Compare Totals to the Previous Period or the Previous Year, with an amount change column,
 * https://support.freshbooks.com/hc/en-us/articles/219089507).
 *
 * Pure helpers: picking the comparison period, and merging two Profit and Loss reports into one
 * with a column per period, the change and the percent change. Money math is in integer minor units.
 */
import { fromMinor, toMinor } from "../../shared/business";

export const COMPARE_MODES = ["previous-period", "previous-year"] as const;
export type CompareMode = (typeof COMPARE_MODES)[number];

/** The compare mode from a request param ("previous-period", "previousYear", ...), or null. */
export function parseCompareMode(value: string | null | undefined): CompareMode | null {
  const v = (value ?? "")
    .trim()
    .replaceAll(/([a-z])([A-Z])/g, "$1-$2")
    .toLowerCase();
  return (COMPARE_MODES as readonly string[]).includes(v) ? (v as CompareMode) : null;
}

type Ymd = { y: number; m: number; d: number };

const parse = (iso: string): Ymd => {
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d };
};
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const fmt = ({ y, m, d }: Ymd) =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const isMonthEnd = ({ y, m, d }: Ymd) => d === daysInMonth(y, m);

/** Moves a date by whole months; a month-end stays a month-end, other days are clamped. */
function addMonths(iso: string, months: number): string {
  const p = parse(iso);
  const index = p.y * 12 + (p.m - 1) + months;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const d = isMonthEnd(p) ? daysInMonth(y, m) : Math.min(p.d, daysInMonth(y, m));
  return fmt({ y, m, d });
}

function addDays(iso: string, days: number): string {
  const p = parse(iso);
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return fmt({ y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() });
}

function dayCount(start: string, end: string): number {
  const a = parse(start);
  const b = parse(end);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000) + 1;
}

/**
 * The period to compare with.
 *  - previous-year: the same dates a year earlier (Feb 29 → Feb 28; a month end stays a month end).
 *  - previous-period: the period of the same length that ends the day before `start`. A range of
 *    whole months compares with the same number of whole months (Q2 → Q1, March → February).
 */
export function comparisonPeriod(
  start: string,
  end: string,
  mode: CompareMode,
): { start: string; end: string } {
  if (mode === "previous-year") return { start: addMonths(start, -12), end: addMonths(end, -12) };
  const s = parse(start);
  const e = parse(end);
  if (s.d === 1 && isMonthEnd(e)) {
    const months = (e.y - s.y) * 12 + (e.m - s.m) + 1;
    return { start: addMonths(start, -months), end: addDays(start, -1) };
  }
  const days = dayCount(start, end);
  return { start: addDays(start, -days), end: addDays(start, -1) };
}

type Row = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  indentLevel?: 0 | 1 | 2;
  badgeCells?: boolean;
  [key: string]: unknown;
};

/** The period total of a row: its last cell. */
const total = (row: Row | undefined): number => {
  const v = row?.cells[row.cells.length - 1];
  return typeof v === "number" ? v : 0;
};

/** "12.5%", or "—" when there is nothing to compare with. Rounded half away from zero. */
export function percentChange(current: number, previous: number): string {
  const prevMinor = toMinor(previous);
  if (prevMinor === 0) return "—";
  const diffMinor = toMinor(current) - prevMinor;
  // Tenths of a percent, from integers: diff / |prev| × 1000, rounded half away from zero.
  const scaled = (diffMinor * 1000) / Math.abs(prevMinor);
  const tenths = Math.sign(scaled) * Math.round(Math.abs(scaled));
  const text = (tenths / 10).toFixed(1).replace(/\.0$/, "");
  return `${tenths > 0 ? "+" : ""}${text === "-0" ? "0" : text}%`;
}

/** Each row with a key that is the same for the same line in both reports. */
function keyed(rows: Row[]): Array<{ key: string; row: Row }> {
  let parent = "";
  return rows.map((row) => {
    const level = row.indentLevel ?? 0;
    if (level <= 1) parent = row.label;
    const key =
      row.kind === "total"
        ? "total"
        : level === 2
          ? `${parent}>${row.label}`
          : `${row.kind ?? "line"}|${row.label}`;
    return { key, row };
  });
}

/**
 * Merges the current and the comparison period's Profit and Loss rows. Each line has four cells:
 * the current total, the comparison total, the change and the percent change. A line in only one
 * period shows 0 in the other.
 */
export function mergeComparisonRows<R extends Row>(current: R[], previous: R[]): R[] {
  const cur = keyed(current);
  const prev = keyed(previous);
  const curByKey = new Map(cur.map((x) => [x.key, x.row]));
  const prevByKey = new Map(prev.map((x) => [x.key, x.row]));
  const order = cur.map((x) => x.key);
  let before: string | null = null;
  for (const { key } of prev) {
    if (!order.includes(key)) order.splice(before ? order.indexOf(before) + 1 : 0, 0, key);
    before = key;
  }

  const out: R[] = [];
  for (const key of order) {
    const c = curByKey.get(key);
    const p = prevByKey.get(key);
    const template = (c ?? p)!;
    if (template.kind === "section") {
      out.push({ ...template, cells: ["", "", "", ""] } as R);
      continue;
    }
    if (template.badgeCells) {
      const last = (r: Row | undefined) => (r ? String(r.cells[r.cells.length - 1] ?? "") : "—");
      out.push({ ...template, cells: [last(c), last(p), "", ""] } as R);
      continue;
    }
    const a = total(c);
    const b = total(p);
    out.push({
      ...template,
      cells: [a, b, fromMinor(toMinor(a) - toMinor(b)), percentChange(a, b)],
    } as R);
  }

  // The "Expenses" placeholder of a period with no expenses isn't needed when the other has some.
  const lessIdx = out.findIndex((r) => r.kind === "section" && r.label === "Less Expenses");
  const totalIdx = out.findIndex((r) => r.label === "Total Expenses");
  if (lessIdx >= 0 && totalIdx - lessIdx > 2) {
    return out.filter(
      (r, i) =>
        !(
          i > lessIdx &&
          i < totalIdx &&
          r.label === "Expenses" &&
          r.kind === "line" &&
          r.cells[0] === 0 &&
          r.cells[1] === 0
        ),
    );
  }
  return out;
}
