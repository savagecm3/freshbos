/**
 * An invoice's payment schedule and how far each installment is paid (see src/shared/payment-schedule.ts),
 * for the portal, Checkout, reminders, late fees and the PDF.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoiceLines, invoices } from "../../db/schema";
import { isLateFeeLine, lateFeeLinesMinor } from "../../shared/late-payments";
import { parseMinor } from "../../shared/money";
import {
  invoicePaymentSchedule,
  nextInstallment,
  scheduleProgress,
} from "../../shared/payment-schedule";
import type { InstallmentProgress, PaymentSchedule } from "../../shared/payment-schedule";
import { businessToday, loadReportBusinessInfo } from "./business-info";

type InvoiceRow = typeof invoices.$inferSelect;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the invoice's late fee lines add to it, tax included, in minor units. */
export function invoiceLateFeeMinor(db: DatabaseClient, invoiceSourceId: string): number {
  const lines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, invoiceSourceId))
    .all();
  return lateFeeLinesMinor(
    lines.map((l) => ({
      qty: l.quantity ?? "1",
      unitCost: l.unitCostAmount ?? "0",
      taxRate1: Number(l.taxRate1) || 0,
      taxRate2: Number(l.taxRate2) || 0,
      compoundedTax: Boolean(l.compoundedTax),
      lateFee: isLateFeeLine(l),
    })),
  );
}

/** The outstanding balance in minor units (the column, else total − paid). */
function outstandingMinor(inv: InvoiceRow): number {
  if (
    inv.outstanding !== null &&
    inv.outstanding !== "" &&
    Number.isFinite(Number(inv.outstanding))
  )
    return parseMinor(inv.outstanding);
  return parseMinor(inv.amount) - parseMinor(inv.paidAmount ?? 0);
}

export type InvoiceSchedule = {
  schedule: PaymentSchedule;
  installments: InstallmentProgress[];
  /** The first installment with something still owed, or null when all are paid. */
  next: InstallmentProgress | null;
};

/** The invoice's payment schedule with each installment's progress, or null when it has none. */
export function invoiceSchedule(
  db: DatabaseClient,
  inv: InvoiceRow,
  today = businessToday(loadReportBusinessInfo(db)),
): InvoiceSchedule | null {
  const schedule = invoicePaymentSchedule(inv.rawJson);
  if (!schedule) return null;
  const totalMinor = parseMinor(inv.amount);
  const lateFeeMinor = invoiceLateFeeMinor(db, inv.sourceId);
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const applied = isRecord(raw.late_fee_applied) ? raw.late_fee_applied : {};
  const installments = scheduleProgress({
    schedule,
    baseMinor: totalMinor - lateFeeMinor,
    lateFeeMinor,
    lateFeeInstallment: Number(applied.installment) || null,
    coveredMinor: Math.max(0, totalMinor - Math.max(0, outstandingMinor(inv))),
    today,
  });
  return { schedule, installments, next: nextInstallment(installments) };
}
