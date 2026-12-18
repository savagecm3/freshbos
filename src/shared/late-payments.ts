/**
 * Late-payment reminders and late fees: the settings shapes, their defaults and the schedule and fee
 * math, shared by the server (which sends and charges) and the editor (which describes them).
 *
 * Shapes follow FreshBooks' API (`late_reminders` and `late_fee` on clients and invoices), so imported
 * settings work as they are:
 *
 *  - late_reminders: up to 3 of { position, enabled, delay, body }. `delay` is days from the due date
 *    (FreshBooks also wrote `days`). A reminder before the due date has `when: "before"` (a negative
 *    delay is read the same way).
 *  - late_fee: { enabled, type: "percent" | "flat", calculation_type: "total" | "outstanding", value,
 *    days, repeat, compounded_taxes, first_tax_name, first_tax_percent, second_tax_name,
 *    second_tax_percent }. It's a one-time fee added as a line item `days` after the due date.
 */
import { computeDocumentMath } from "./document-math";
import type { DocumentMathLine } from "./document-math";
import { parseMinor, percentOfMinor } from "./money";

export const MAX_REMINDERS = 3;
export const MAX_REMINDER_DAYS = 365;
/**
 * A late fee line. Freshbos marks the line it adds (`late_fee: true` in the line's raw JSON, `lateFee:
 * true` on the editor's and API's lines), so the line is known whatever language its name is in. An
 * imported FreshBooks late fee has no marker and is known by its English name, "Late Fee"; it gets the
 * marker the next time the invoice is saved. Pass the line (or, for older callers, just its name).
 * The invoice discount doesn't apply to it, a percentage deposit leaves it out, and a second fee is
 * never added while one is on the invoice.
 */
export function isLateFeeLine(line: unknown): boolean {
  if (typeof line === "string") return isLateFeeName(line);
  if (!isRecord(line)) return false;
  if (line.lateFee === true || line.late_fee === true) return true;
  const raw = isRecord(line.rawJson) ? line.rawJson : null;
  if (raw?.late_fee === true) return true;
  return isLateFeeName(line.name);
}

/** Raw JSON key that marks the line the importer adds for a source total its lines don't explain. */
export const IMPORT_ADJUSTMENT_KEY = "freshbos_import_adjustment";

/** The line the importer adds to hold an unexplained difference in a source document's total. */
export function isImportAdjustmentLine(line: unknown): boolean {
  if (!isRecord(line)) return false;
  const raw = isRecord(line.rawJson) ? line.rawJson : line;
  return raw[IMPORT_ADJUSTMENT_KEY] === true;
}

/**
 * Whether the document's discount applies to a line: not to a late fee (charged as set), nor to an
 * import adjustment line (a difference in the source total, not a sale).
 */
export function isDiscountableLine(line: unknown): boolean {
  return !isLateFeeLine(line) && !isImportAdjustmentLine(line);
}

function isLateFeeName(name: unknown): boolean {
  return typeof name === "string" && /^\s*late\s*fee\s*$/i.test(name);
}

/**
 * What the late fee lines add to a document, tax included, in minor units. A late fee isn't
 * discounted, so its lines work out the same on their own as on the whole document.
 */
export function lateFeeLinesMinor(
  lines: ReadonlyArray<DocumentMathLine & { lateFee?: boolean }>,
): number {
  const fees = lines.filter((l) => l.lateFee);
  if (!fees.length) return 0;
  return computeDocumentMath(
    fees.map((l) => ({ ...l, discountable: false })),
    {},
  ).totalMinor;
}

export type ReminderWhen = "before" | "after";

export type LateReminder = {
  position: number;
  enabled: boolean;
  /** Days from the due date (0 = on the due date). */
  delay: number;
  when: ReminderWhen;
  /** Optional personal message for this reminder, added to the reminder email. */
  body: string;
};

export type LateFeeType = "percent" | "flat";
export type LateFeeCalculation = "total" | "outstanding";

export type LateFee = {
  enabled: boolean;
  type: LateFeeType;
  /** For a percentage: of the invoice total or of the outstanding balance. */
  calculation_type: LateFeeCalculation;
  /** Percent (e.g. "1.5") or a flat amount in the invoice currency (e.g. "25.00"). */
  value: string;
  /** Days after the due date. */
  days: number;
  /** FreshBooks' flag, kept for imports. Late fees are one-time, as in FreshBooks. */
  repeat: boolean;
  compounded_taxes: boolean;
  first_tax_name: string | null;
  first_tax_percent: string;
  second_tax_name: string | null;
  second_tax_percent: string;
};

/** Settings → Reminders: the defaults copied onto new invoices, and the reminder email. */
export type RemindersSettings = {
  reminders: LateReminder[];
  subject: string;
  body: string;
  lateFee: LateFee;
};

export const DEFAULT_REMINDER_SUBJECT =
  "Reminder: Invoice {{invoice_number}} from {{company_name}} is {{invoice_state}}";

export const DEFAULT_REMINDER_BODY = [
  "Hi {{client_first_name}},",
  "",
  "Your payment of {{amount_due}} for invoice {{invoice_number}} from {{company_name}} {{due_status}}.",
  "",
  "{{reminder_message}}",
  "",
  "View and pay the invoice: {{invoice_link}}",
  "",
  "Thank you,",
  "{{company_name}}",
].join("\n");

/** Template variables a reminder email can use, for the settings page. */
export const REMINDER_TEMPLATE_VARIABLES = [
  "client_first_name",
  "client_name",
  "company_name",
  "invoice_number",
  "amount_due",
  "invoice_total",
  "due_date",
  "due_status",
  "invoice_state",
  "days_overdue",
  "invoice_link",
  "reminder_message",
  "installment_line",
  "signature",
] as const;

export function defaultReminders(): LateReminder[] {
  return [
    { position: 1, enabled: false, delay: 1, when: "after", body: "" },
    { position: 2, enabled: false, delay: 7, when: "after", body: "" },
    { position: 3, enabled: false, delay: 14, when: "after", body: "" },
  ];
}

export function defaultLateFee(): LateFee {
  return {
    enabled: false,
    type: "percent",
    calculation_type: "outstanding",
    value: "0",
    days: 30,
    repeat: false,
    compounded_taxes: false,
    first_tax_name: null,
    first_tax_percent: "0",
    second_tax_name: null,
    second_tax_percent: "0",
  };
}

export function defaultRemindersSettings(): RemindersSettings {
  return {
    reminders: defaultReminders(),
    subject: DEFAULT_REMINDER_SUBJECT,
    body: DEFAULT_REMINDER_BODY,
    lateFee: defaultLateFee(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function bool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string") return value === "true" || value === "1";
  return Boolean(value);
}

function wholeDays(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_REMINDER_DAYS, Math.abs(Math.round(n)));
}

/** A non-negative decimal as a string, or "0". */
function decimal(value: unknown, max: number): string {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return "0";
  return String(Math.min(max, Math.round(n * 10_000) / 10_000));
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/**
 * Reminders from FreshBooks' or our own shape (an array, or its JSON). Null when there are none, which
 * means "not set here" (an invoice with no reminders of its own sends none; a client falls back to the
 * defaults).
 */
export function normalizeReminders(input: unknown): LateReminder[] | null {
  const list = parseJson(input);
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = list
    .filter(isRecord)
    .slice(0, MAX_REMINDERS)
    .map((r, i): LateReminder => {
      const raw = Number(r.delay ?? r.days ?? 0);
      const when: ReminderWhen =
        r.when === "before" || (Number.isFinite(raw) && raw < 0) ? "before" : "after";
      return {
        position: i + 1,
        enabled: bool(r.enabled),
        delay: wholeDays(raw, 0),
        when,
        body: text(r.body, 4096),
      };
    });
  return out.length ? out : null;
}

/** A late fee from FreshBooks' or our own shape (an object, or its JSON). Null when not set. */
export function normalizeLateFee(input: unknown): LateFee | null {
  const fee = parseJson(input);
  if (!isRecord(fee)) return null;
  const type: LateFeeType = String(fee.type ?? "").toLowerCase() === "flat" ? "flat" : "percent";
  const calc = String(fee.calculation_type ?? fee.calculationType ?? "").toLowerCase();
  return {
    enabled: bool(fee.enabled),
    type,
    calculation_type: calc === "total" ? "total" : "outstanding",
    value: decimal(fee.value, type === "percent" ? 100 : 1_000_000_000),
    days: wholeDays(fee.days, 0),
    repeat: bool(fee.repeat),
    compounded_taxes: bool(fee.compounded_taxes ?? fee.compoundedTaxes),
    first_tax_name: text(fee.first_tax_name ?? fee.firstTaxName, 100) || null,
    first_tax_percent: decimal(fee.first_tax_percent ?? fee.firstTaxPercent, 100),
    second_tax_name: text(fee.second_tax_name ?? fee.secondTaxName, 100) || null,
    second_tax_percent: decimal(fee.second_tax_percent ?? fee.secondTaxPercent, 100),
  };
}

/** Settings → Reminders, filled in with defaults and validated. */
export function normalizeRemindersSettings(input: unknown): RemindersSettings {
  const s = isRecord(input) ? input : {};
  const defaults = defaultRemindersSettings();
  const given = normalizeReminders(s.reminders) ?? [];
  // Always three slots, so the settings page can show each one.
  const reminders = defaults.reminders.map((d, i) => given[i] ?? d);
  const subject = text(s.subject, 300).trim();
  const body = text(s.body, 4096);
  return {
    reminders,
    subject: subject || defaults.subject,
    body: body.trim() ? body : defaults.body,
    lateFee: normalizeLateFee(s.lateFee ?? s.late_fee) ?? defaults.lateFee,
  };
}

/** True when any reminder is switched on. */
export function remindersOn(reminders: LateReminder[] | null | undefined): boolean {
  return Boolean(reminders?.some((r) => r.enabled));
}

/** True when a late fee is switched on and would charge something. */
export function lateFeeOn(fee: LateFee | null | undefined): boolean {
  return Boolean(fee?.enabled && Number(fee.value) > 0);
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && ISO_DATE.test(value);
}

export function addIsoDays(date: string, days: number): string {
  const m = ISO_DATE.exec(date);
  if (!m) return date;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return t.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Days from the due date, negative before it. */
export function reminderOffset(r: Pick<LateReminder, "delay" | "when">): number {
  return r.when === "before" ? -r.delay : r.delay;
}

/** The day a reminder goes out for an invoice due on `dueDate`. */
export function reminderDate(dueDate: string, r: Pick<LateReminder, "delay" | "when">): string {
  return addIsoDays(dueDate, reminderOffset(r));
}

/** The day a late fee is added to an invoice due on `dueDate`. */
export function lateFeeDate(dueDate: string, fee: Pick<LateFee, "days">): string {
  return addIsoDays(dueDate, fee.days);
}

export function describeReminder(r: Pick<LateReminder, "delay" | "when">): string {
  if (r.delay === 0) return "on the due date";
  return `${r.delay} day${r.delay === 1 ? "" : "s"} ${r.when} the due date`;
}

// ---------------------------------------------------------------------------
// Late fee math (minor units, rounded half away from zero once)
// ---------------------------------------------------------------------------

/**
 * The late fee before tax, in minor units. A percentage is of the invoice total or of the outstanding
 * balance, as the fee says; a flat fee is its value. Never negative.
 */
export function lateFeeMinor(
  fee: Pick<LateFee, "type" | "calculation_type" | "value">,
  amounts: { totalMinor: number; outstandingMinor: number },
): number {
  if (fee.type === "flat") return Math.max(0, parseMinor(fee.value));
  const base = fee.calculation_type === "total" ? amounts.totalMinor : amounts.outstandingMinor;
  return Math.max(0, percentOfMinor(Math.max(0, base), fee.value));
}
