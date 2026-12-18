/**
 * Payment schedules: one invoice paid in installments on set dates (FreshBooks "Add a Payment Schedule",
 * https://support.freshbooks.com/hc/en-us/articles/115013879027). Shared by the server (portal Checkout,
 * reminders, late fees, the PDF) and the app (the editor and the invoice page).
 *
 * - 2 to 12 installments, each with a due date and either a percent of the invoice or a fixed amount.
 *   Percents add up to 100; amounts add up to the invoice total. The dates go forward in time.
 * - The schedule covers the invoice total without late fees. A late fee is due with the installment
 *   that was late when it was added (`late_fee_applied.installment` in the invoice's raw JSON), or with
 *   the last installment for a fee that came from elsewhere (an import, typed by hand).
 * - Payments count toward the installments in order: the first is paid off before the second, and so on.
 * - The schedule doesn't change the invoice's status or due date (FreshBooks: "Payment schedules do not
 *   affect the status of the invoice"); reminders go out for each installment instead of the due date.
 * - A schedule and a deposit don't go together: a schedule's first installment is its deposit.
 *
 * Stored on the invoice's raw JSON as `paymentSchedule: { mode, installments: [{ dueDate, value }] }`.
 * All amounts are integer minor units (see money.ts).
 */
import { formatMinor, parseMinor, percentOfMinor } from "./money";

export const MIN_INSTALLMENTS = 2;
export const MAX_INSTALLMENTS = 12;

export type ScheduleMode = "percent" | "amount";

export type ScheduleInstallment = {
  /** YYYY-MM-DD */
  dueDate: string;
  /** A percent of the invoice ("25") or an amount in its currency ("250.00"), by the schedule's mode. */
  value: string;
};

export type PaymentSchedule = {
  mode: ScheduleMode;
  installments: ScheduleInstallment[];
};

export type InstallmentStatus = "paid" | "partial" | "due" | "overdue";

export type InstallmentProgress = {
  /** 1-based */
  position: number;
  dueDate: string;
  /** What the installment asks for, late fee included. */
  amountMinor: number;
  paidMinor: number;
  /** What is still owed on it. */
  dueMinor: number;
  status: InstallmentStatus;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decimalText(value: unknown): string {
  const raw = isRecord(value) ? value.amount : value;
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return "0";
  return String(Math.round(n * 10_000) / 10_000);
}

/**
 * A schedule from an invoice's raw JSON or a request body (`paymentSchedule` or `payment_schedule`, an
 * object or its JSON). Null when there is none. Lenient: checking is validatePaymentSchedule's job.
 */
export function normalizePaymentSchedule(input: unknown): PaymentSchedule | null {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  const list = Array.isArray(value.installments) ? value.installments : [];
  const mode: ScheduleMode = value.mode === "amount" ? "amount" : "percent";
  const installments = list.filter(isRecord).map((i): ScheduleInstallment => ({
    dueDate: String(i.dueDate ?? i.due_date ?? "").slice(0, 10),
    value: decimalText(i.value ?? (mode === "percent" ? i.percent : i.amount)),
  }));
  return installments.length ? { mode, installments } : null;
}

/** The schedule saved on an invoice (its raw JSON), or null. */
export function invoicePaymentSchedule(rawJson: unknown): PaymentSchedule | null {
  const raw = isRecord(rawJson) ? rawJson : {};
  return normalizePaymentSchedule(raw.paymentSchedule ?? raw.payment_schedule);
}

/**
 * What's wrong with a schedule for an invoice of `baseMinor` (its total without late fees), or null
 * when it may be saved. The messages are for the person editing the invoice.
 */
export function validatePaymentSchedule(
  schedule: PaymentSchedule,
  baseMinor: number,
): string | null {
  const list = schedule.installments;
  if (list.length < MIN_INSTALLMENTS || list.length > MAX_INSTALLMENTS)
    return `A payment schedule has ${MIN_INSTALLMENTS} to ${MAX_INSTALLMENTS} installments.`;
  for (const [i, inst] of list.entries()) {
    if (!ISO_DATE.test(inst.dueDate) || Number.isNaN(Date.parse(`${inst.dueDate}T00:00:00Z`)))
      return `Installment ${i + 1} needs a due date.`;
    if (i > 0 && inst.dueDate <= list[i - 1].dueDate)
      return `Installment ${i + 1} must be due after installment ${i}.`;
    if (!(Number(inst.value) > 0)) return `Installment ${i + 1} needs an amount.`;
  }
  if (schedule.mode === "percent") {
    // In hundredths of a percent, so 33.33 + 33.33 + 33.34 adds up exactly.
    const total = list.reduce((sum, i) => sum + Math.round(Number(i.value) * 100), 0);
    if (total !== 10_000) return "The installments must add up to 100%.";
  } else {
    const total = list.reduce((sum, i) => sum + parseMinor(i.value), 0);
    if (total !== baseMinor)
      return `The installments add up to ${formatMinor(total)}, not the invoice total of ${formatMinor(baseMinor)}.`;
  }
  return null;
}

/**
 * Each installment's share of `baseMinor`, adding up to it exactly. Percents are rounded and the last
 * installment takes what's left. Fixed amounts that no longer add up (the invoice changed through the
 * API without its schedule) are fitted: the last installment takes the difference, never going below 0.
 */
export function installmentAmountsMinor(schedule: PaymentSchedule, baseMinor: number): number[] {
  const base = Math.max(0, baseMinor);
  const list = schedule.installments;
  if (!list.length) return [];
  const amounts =
    schedule.mode === "percent"
      ? list.map((i) => percentOfMinor(base, i.value))
      : list.map((i) => Math.max(0, parseMinor(i.value)));
  // Fit to the base from the end: the last installment absorbs rounding and changes.
  let diff = base - amounts.reduce((a, b) => a + b, 0);
  for (let i = amounts.length - 1; i >= 0 && diff !== 0; i--) {
    const next = Math.max(0, amounts[i] + diff);
    diff -= next - amounts[i];
    amounts[i] = next;
  }
  return amounts;
}

/**
 * The schedule's installments and how far each is paid.
 *
 * @param baseMinor the invoice total without late fees
 * @param lateFeeMinor what the late fee lines add (tax included)
 * @param lateFeeInstallment 1-based installment the late fee is due with (default: the last)
 * @param coveredMinor what has been paid or credited on the invoice (total − outstanding)
 * @param today YYYY-MM-DD, for "overdue"
 */
export function scheduleProgress(input: {
  schedule: PaymentSchedule;
  baseMinor: number;
  lateFeeMinor?: number;
  lateFeeInstallment?: number | null;
  coveredMinor: number;
  today: string;
}): InstallmentProgress[] {
  const amounts = installmentAmountsMinor(input.schedule, input.baseMinor);
  const fee = Math.max(0, input.lateFeeMinor ?? 0);
  if (fee > 0 && amounts.length) {
    const at = Number(input.lateFeeInstallment);
    const index =
      Number.isInteger(at) && at >= 1 && at <= amounts.length ? at - 1 : amounts.length - 1;
    amounts[index] += fee;
  }
  let left = Math.max(0, input.coveredMinor);
  return input.schedule.installments.map((inst, i) => {
    const amountMinor = amounts[i] ?? 0;
    const paidMinor = Math.min(left, amountMinor);
    left -= paidMinor;
    const dueMinor = amountMinor - paidMinor;
    const status: InstallmentStatus =
      dueMinor <= 0
        ? "paid"
        : inst.dueDate < input.today
          ? "overdue"
          : paidMinor > 0
            ? "partial"
            : "due";
    return { position: i + 1, dueDate: inst.dueDate, amountMinor, paidMinor, dueMinor, status };
  });
}

/** The first installment with something still owed on it, or null when all are paid. */
export function nextInstallment(progress: InstallmentProgress[]): InstallmentProgress | null {
  return progress.find((p) => p.dueMinor > 0) ?? null;
}

/** A schedule as the editor sends it, with amounts as strings rounded to cents or 4-decimal percents. */
export function schedulePayload(schedule: PaymentSchedule): PaymentSchedule {
  return {
    mode: schedule.mode,
    installments: schedule.installments.map((i) => ({
      dueDate: i.dueDate,
      value: schedule.mode === "amount" ? formatMinor(parseMinor(i.value)) : decimalText(i.value),
    })),
  };
}

/**
 * An even split of `count` installments for the editor: equal percents (the last takes the rounding),
 * a month apart from `firstDate`.
 */
export function evenSchedule(count: number, firstDate: string): PaymentSchedule {
  const n = Math.min(MAX_INSTALLMENTS, Math.max(MIN_INSTALLMENTS, Math.round(count)));
  const share = Math.floor(10_000 / n);
  return {
    mode: "percent",
    installments: Array.from({ length: n }, (_, i) => ({
      dueDate: addMonths(firstDate, i),
      value: String((i === n - 1 ? 10_000 - share * (n - 1) : share) / 100),
    })),
  };
}

/** `date` plus whole months, kept to the month's last day (Jan 31 + 1 month = Feb 28). */
export function addMonths(date: string, months: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1 + months;
  const d = Number(m[3]);
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, mo, Math.min(d, last))).toISOString().slice(0, 10);
}

/**
 * The schedule for a duplicate of an invoice issued on `fromDate`, issued on `toDate`: each installment
 * moves by the same number of days, percents stay as they are. Fixed amounts stay too, unless the
 * original had a late fee added (the copy's total then differs), when they become the same split in
 * percents. Null when the invoice has no schedule.
 */
export function copiedSchedule(
  rawJson: unknown,
  fromDate: string | null | undefined,
  toDate: string,
): PaymentSchedule | null {
  const schedule = invoicePaymentSchedule(rawJson);
  if (!schedule) return null;
  const from = Date.parse(`${String(fromDate ?? "").slice(0, 10)}T00:00:00Z`);
  const to = Date.parse(`${toDate}T00:00:00Z`);
  const offset = Number.isNaN(from) || Number.isNaN(to) ? 0 : Math.round((to - from) / 86_400_000);
  const shift = (date: string) => {
    const t = Date.parse(`${date}T00:00:00Z`);
    return Number.isNaN(t) ? date : new Date(t + offset * 86_400_000).toISOString().slice(0, 10);
  };
  const raw = isRecord(rawJson) ? rawJson : {};
  let installments = schedule.installments.map((i) => ({ ...i, dueDate: shift(i.dueDate) }));
  let mode = schedule.mode;
  if (mode === "amount" && raw.late_fee_applied) {
    const amounts = installments.map((i) => parseMinor(i.value));
    const total = amounts.reduce((a, b) => a + b, 0);
    if (total > 0) {
      // In hundredths of a percent; the last takes the rounding so they add up to 100.
      const shares = amounts.map((a) => Math.floor((a * 10_000) / total));
      shares[shares.length - 1] += 10_000 - shares.reduce((a, b) => a + b, 0);
      installments = installments.map((i, n) => ({ ...i, value: String(shares[n] / 100) }));
      mode = "percent";
    }
  }
  return { mode, installments };
}
