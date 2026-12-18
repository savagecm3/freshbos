/**
 * Deposits and partial payments, shared by the server (portal Checkout validation) and the app.
 *
 * A document requests a deposit as a percent of its total or as a flat amount (FreshBooks: "Request a
 * Deposit"). Payments count toward the deposit first: once they cover it the deposit is paid and the rest of
 * the balance is due as usual. All amounts are integer minor units (see money.ts).
 */
import { formatMinor, parseMinor, percentOfMinor } from "./money";

export type DepositStatus = "none" | "due" | "partial" | "paid";

/** Smallest amount a client may choose for a partial payment (Stripe's minimum charge is about 0.50). */
export const MIN_PARTIAL_PAYMENT_MINOR = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A number from a stored deposit field ("25", 25, or a FreshBooks import's { amount, code }). */
function depositNumber(value: unknown): number {
  const n = Number(isRecord(value) ? value.amount : value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The deposit a document requests, in minor units: a percent of `totalMinor`, else the flat amount, never more
 * than the total. Reads the editor's fields (`depositPercent`, `depositAmount`), then a FreshBooks import's,
 * then the invoice columns.
 */
export function requestedDepositMinor(
  rawJson: unknown,
  totalMinor: number,
  columns: { depositPercentage?: string | null; depositAmount?: string | null } = {},
): { percent: number; amountMinor: number } {
  const raw = isRecord(rawJson) ? rawJson : {};
  const percent = Math.min(
    100,
    depositNumber(
      raw.depositPercent ??
        raw.deposit_percentage ??
        raw.deposit_percent ??
        columns.depositPercentage,
    ),
  );
  const flat = depositNumber(raw.depositAmount ?? raw.deposit_amount ?? columns.depositAmount);
  const amountMinor =
    percent > 0 ? percentOfMinor(totalMinor, percent) : parseMinor(flat.toFixed(2));
  return { percent, amountMinor: Math.max(0, Math.min(amountMinor, Math.max(0, totalMinor))) };
}

/** How much of the deposit is still due, and its status, given what has been paid on the document. */
export function depositProgress(
  depositMinor: number,
  paidMinor: number,
): { dueMinor: number; status: DepositStatus } {
  if (depositMinor <= 0) return { dueMinor: 0, status: "none" };
  const dueMinor = Math.max(0, depositMinor - Math.max(0, paidMinor));
  const status = dueMinor === 0 ? "paid" : dueMinor < depositMinor ? "partial" : "due";
  return { dueMinor, status };
}

export const DEPOSIT_STATUS_LABELS: Record<Exclude<DepositStatus, "none">, string> = {
  due: "Deposit Due",
  partial: "Deposit Partially Paid",
  paid: "Deposit Paid",
};

/**
 * Whether a client may pay part of an invoice: the invoice's own setting when it has one (the editor's
 * `allowPartialPayments`, or a FreshBooks import's `allow_partial_payments`), else the business default from
 * Settings → Payment Options.
 */
export function partialPaymentsAllowed(
  invoiceRaw: unknown,
  businessDefault: unknown,
  importedOverride?: unknown,
): boolean {
  const raw = isRecord(invoiceRaw) ? invoiceRaw : {};
  const own = raw.allowPartialPayments ?? raw.allow_partial_payments ?? importedOverride;
  if (typeof own === "boolean") return own;
  return businessDefault === true;
}

/** The amounts a client may pay on an invoice through the portal. */
export type PaymentChoices = {
  outstandingMinor: number;
  depositMinor: number;
  depositDueMinor: number;
  depositStatus: DepositStatus;
  allowPartial: boolean;
  /** Smallest partial amount (the whole balance when it is smaller). */
  minimumMinor: number;
  /**
   * A payment schedule's next installment: what is still owed on it, its number (1-based), how many
   * there are and its due date. Null without a schedule (see payment-schedule.ts).
   */
  installment: {
    dueMinor: number;
    position: number;
    count: number;
    dueDate: string;
  } | null;
};

export function paymentChoices(input: {
  outstandingMinor: number;
  paidMinor: number;
  depositMinor: number;
  allowPartial: boolean;
  installment?: PaymentChoices["installment"];
}): PaymentChoices {
  const outstandingMinor = Math.max(0, input.outstandingMinor);
  const { dueMinor, status } = depositProgress(input.depositMinor, input.paidMinor);
  return {
    outstandingMinor,
    depositMinor: input.depositMinor,
    depositDueMinor: Math.min(dueMinor, outstandingMinor),
    depositStatus: status,
    allowPartial: input.allowPartial,
    minimumMinor: Math.min(MIN_PARTIAL_PAYMENT_MINOR, outstandingMinor),
    installment:
      input.installment && input.installment.dueMinor > 0
        ? {
            ...input.installment,
            dueMinor: Math.min(input.installment.dueMinor, outstandingMinor),
          }
        : null,
  };
}

/**
 * Checks an amount the client chose: the whole balance, the deposit still due, a payment schedule's next
 * installment, or (with partial payments on) anything from the minimum up to the balance. Returns an error
 * message, or null when it may be charged.
 */
export function chosenAmountError(choices: PaymentChoices, amountMinor: number): string | null {
  const { outstandingMinor, depositDueMinor, allowPartial, minimumMinor, installment } = choices;
  if (amountMinor === outstandingMinor && amountMinor > 0) return null;
  if (depositDueMinor > 0 && amountMinor === depositDueMinor) return null;
  if (installment && installment.dueMinor > 0 && amountMinor === installment.dueMinor) return null;
  if (
    allowPartial &&
    amountMinor >= minimumMinor &&
    amountMinor > 0 &&
    amountMinor <= outstandingMinor
  )
    return null;
  if (!allowPartial)
    return installment
      ? "This invoice can only be paid in full or by its next installment."
      : "This invoice can only be paid in full or by its deposit.";
  return `Choose an amount between ${formatMinor(minimumMinor)} and ${formatMinor(outstandingMinor)}.`;
}
