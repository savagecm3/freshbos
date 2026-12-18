// Client credit (credit notes and overpayments) helpers for the browser.
import type { GenericRow } from "./api";
import { apiSend } from "./api";
import { creditRemainingCents } from "../pages/ops/clients";
import { creditTypeLabel, overpaymentInvoiceSourceId } from "../../shared/credits";

export { creditTypeLabel, overpaymentInvoiceSourceId };

const vis = (c: GenericRow) =>
  (c as unknown as { visibilityState?: number | null }).visibilityState ?? 0;
const typeOf = (c: GenericRow) =>
  (c as unknown as { creditType?: string | null }).creditType ??
  (c.rawJson?.credit_type as string | undefined);

/** "Overpayment #0000003" / "Credit Note #0000004" */
export function creditLabel(c: GenericRow): string {
  return `${creditTypeLabel(typeOf(c))} #${c.sourceNumber || c.sourceId}`;
}

/** A client's credits with something left, in one currency, oldest first. */
export function availableCredits(
  credits: GenericRow[],
  clientSourceId: string | null | undefined,
  currency: string,
): GenericRow[] {
  if (!clientSourceId) return [];
  const cur = currency.toUpperCase();
  return credits
    .filter(
      (c) =>
        c.clientSourceId === clientSourceId &&
        vis(c) === 0 &&
        (c.currencyCode || cur).toUpperCase() === cur &&
        creditRemainingCents(c) > 0,
    )
    .sort(
      (a, b) =>
        String(a.issueDate ?? "").localeCompare(String(b.issueDate ?? "")) ||
        Number(a.sourceId) - Number(b.sourceId),
    );
}

/** The client's available credit per currency, in cents. */
export function creditByCurrency(
  credits: GenericRow[],
  clientSourceId: string,
  fallbackCurrency: string,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of credits) {
    if (c.clientSourceId !== clientSourceId || vis(c) !== 0) continue;
    const cents = creditRemainingCents(c);
    if (cents <= 0) continue;
    const cur = (c.currencyCode || fallbackCurrency).toUpperCase();
    out.set(cur, (out.get(cur) ?? 0) + cents);
  }
  return out;
}

/** The Overpayment credit made from an invoice's payments, if any. */
export function overpaymentCreditFor(
  credits: GenericRow[],
  invoiceSourceId: string,
): GenericRow | undefined {
  return credits.find((c) => vis(c) === 0 && overpaymentInvoiceSourceId(c) === invoiceSourceId);
}

/**
 * Applies the given credits (in order) to an invoice until it is paid or the credits run out.
 * Returns the amount applied in cents.
 */
export async function applyCreditsToInvoice(
  invoiceSourceId: string,
  credits: GenericRow[],
  outstandingCents: number,
): Promise<number> {
  let left = outstandingCents;
  let applied = 0;
  for (const c of credits) {
    if (left <= 0) break;
    const cents = Math.min(left, creditRemainingCents(c));
    if (cents <= 0) continue;
    await apiSend(`/api/resources/invoices/${invoiceSourceId}/actions/apply_credit`, "POST", {
      creditNoteSourceId: c.sourceId,
      amount: (cents / 100).toFixed(2),
    });
    left -= cents;
    applied += cents;
  }
  return applied;
}

/** Records a refund of (part of) a credit. */
export function refundCredit(
  creditSourceId: string,
  body: {
    amount: string;
    date: string;
    method?: string;
    note?: string;
    /** Email the client about the refund (the refund template, Settings → Email). */
    sendClientNotification?: boolean;
  },
) {
  return apiSend(
    `/api/resources/creditNotes/${creditSourceId}/actions/refund_credit`,
    "POST",
    body,
  );
}
