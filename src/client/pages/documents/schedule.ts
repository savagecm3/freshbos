// An invoice's payment schedule with each installment's progress, for the invoice page's sheet
// (the server sends the same rows to the client portal: src/server/repositories/payment-schedule.ts).
import { lateFeeLinesMinor } from "../../../shared/late-payments";
import { formatMinor, parseMinor } from "../../../shared/money";
import {
  copiedSchedule,
  invoicePaymentSchedule,
  scheduleProgress,
} from "../../../shared/payment-schedule";
import type { PaymentSchedule } from "../../../shared/payment-schedule";
import type { PaperLineItem, PaperScheduleRow } from "../../components/kit/PaperDocument";

export function invoiceScheduleRows(input: {
  rawJson: unknown;
  lines: PaperLineItem[];
  amount: unknown;
  outstanding: unknown;
  today: string;
}): PaperScheduleRow[] | undefined {
  const schedule = invoicePaymentSchedule(input.rawJson);
  if (!schedule) return undefined;
  const totalMinor = parseMinor(String(input.amount ?? 0));
  const outstandingMinor = parseMinor(String(input.outstanding ?? input.amount ?? 0));
  const lateFeeMinor = lateFeeLinesMinor(
    input.lines.map((l) => ({
      qty: l.qty,
      unitCost: l.rate,
      taxRate1: l.taxName1 ? (l.taxPercent1 ?? 0) : 0,
      taxRate2: l.taxName2 ? (l.taxPercent2 ?? 0) : 0,
      lateFee: Boolean(l.lateFee),
    })),
  );
  const raw = (input.rawJson ?? {}) as Record<string, unknown>;
  const applied = (raw.late_fee_applied ?? {}) as Record<string, unknown>;
  return scheduleProgress({
    schedule,
    baseMinor: totalMinor - lateFeeMinor,
    lateFeeMinor,
    lateFeeInstallment: Number(applied.installment) || null,
    coveredMinor: Math.max(0, totalMinor - Math.max(0, outstandingMinor)),
    today: input.today,
  }).map((i) => ({
    position: i.position,
    dueDate: i.dueDate,
    amount: formatMinor(i.amountMinor),
    paid: formatMinor(i.paidMinor),
    due: formatMinor(i.dueMinor),
    status: i.status,
  }));
}

/**
 * The payment schedule a duplicate of an invoice gets: the same installments, their dates moved by as
 * many days as the copy's issue date (see copiedSchedule). {} without a schedule.
 */
export function duplicatedScheduleFields(
  rawJson: unknown,
  fromDate: string | null | undefined,
  toDate: string,
): { paymentSchedule?: PaymentSchedule } {
  const schedule = copiedSchedule(rawJson, fromDate, toDate);
  return schedule ? { paymentSchedule: schedule } : {};
}
