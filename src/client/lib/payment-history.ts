/**
 * A payment's lines in an invoice's History (FreshBooks lists a refund as its own event, separate
 * from the payment): the payment at what was charged, and one line per refund with its date, amount and reason. A refunded payment's `amount` is
 * what's left after refunds; the server keeps what was charged in `original_amount` and the refunds in
 * `stripe_refunds` (src/server/payments/refunds.ts).
 */
export type PaymentForHistory = {
  date?: string | null;
  amount?: string | number | null;
  currencyCode?: string | null;
  type?: string | null;
  rawJson?: Record<string, unknown> | null;
};

export type PaymentHistoryEntry = {
  kind: "payment" | "refund";
  /** YYYY-MM-DD */
  date: string;
  amount: number;
  /** Payment: its method ("Credit Card"). Refund: its reason, when one was given. */
  detail: string | null;
};

const REASONS: Record<string, string> = {
  duplicate: "Duplicate",
  fraudulent: "Fraudulent",
  requested_by_customer: "Requested by customer",
};

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** "Requested by customer" for Stripe's `requested_by_customer`; other text as written. */
export function refundReasonLabel(reason: unknown): string | null {
  if (typeof reason !== "string" || !reason.trim()) return null;
  return REASONS[reason] ?? reason.trim();
}

export function paymentHistoryEntries(p: PaymentForHistory): PaymentHistoryEntry[] {
  const raw = p.rawJson ?? {};
  const refunded = num(raw.refunded_amount);
  const original = num(raw.original_amount);
  const charged = refunded > 0 && original > 0 ? original : num(p.amount);
  const entries: PaymentHistoryEntry[] = [
    { kind: "payment", date: String(p.date ?? ""), amount: charged, detail: p.type ?? null },
  ];
  const refunds = Array.isArray(raw.stripe_refunds) ? raw.stripe_refunds : [];
  for (const r of refunds) {
    if (typeof r !== "object" || r === null) continue;
    const refund = r as Record<string, unknown>;
    // Only refunds that went through: a pending or failed one hasn't returned any money.
    if (refund.status !== "succeeded") continue;
    entries.push({
      kind: "refund",
      date: String(refund.date ?? p.date ?? ""),
      amount: num(refund.amount),
      detail: refundReasonLabel(refund.reason),
    });
  }
  return entries;
}
