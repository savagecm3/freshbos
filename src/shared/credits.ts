/**
 * Client credits shared by the server and the browser.
 *
 * FreshBooks has two kinds of client credit:
 *  - Credit notes (goodwill, refunds, service credits): a reduction of sales.
 *  - Overpayments: money the client paid above an invoice's total. It is not income; it sits as a
 *    liability (customer credits) until it is applied to another invoice or refunded.
 *
 * An overpayment credit is created and kept in sync by the server, one per invoice. Its raw_json
 * names the invoice under `overpayment_invoice_source_id`. Refunds of any credit are kept in its
 * raw_json under `refunds`.
 */

export const OVERPAYMENT_CREDIT_TYPE = "overpayment";
export const OVERPAYMENT_INVOICE_KEY = "overpayment_invoice_source_id";

export type CreditRefund = {
  id: string;
  amount: string;
  date: string;
  method?: string | null;
  note?: string | null;
  createdAt?: string | null;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function parseRaw(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(raw) ? raw : {};
}

/** True for FreshBooks' "Overpayment" credit type (any spelling FreshBooks or a user used). */
export function isOverpaymentCreditType(type: unknown): boolean {
  const t = String(type ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(/[\s_-]+/g, "");
  return t === "overpayment" || t === "overpaid";
}

/** The invoice an overpayment credit came from, or null (not an overpayment, or not linked). */
export function overpaymentInvoiceSourceId(credit: {
  creditType?: unknown;
  rawJson?: unknown;
}): string | null {
  const raw = parseRaw(credit.rawJson);
  if (!isOverpaymentCreditType(credit.creditType ?? raw.credit_type)) return null;
  const v = raw[OVERPAYMENT_INVOICE_KEY];
  return v === undefined || v === null || v === "" ? null : String(v);
}

/** Refunds recorded against a credit, oldest first. */
export function creditRefunds(rawJson: unknown): CreditRefund[] {
  const list = parseRaw(rawJson).refunds;
  if (!Array.isArray(list)) return [];
  return list
    .filter(isRecord)
    .map((r) => ({
      id: String(r.id ?? ""),
      amount: String(r.amount ?? "0"),
      date: String(r.date ?? ""),
      method: r.method === undefined || r.method === null ? null : String(r.method),
      note: r.note === undefined || r.note === null ? null : String(r.note),
      createdAt: r.createdAt === undefined || r.createdAt === null ? null : String(r.createdAt),
    }))
    .filter((r) => r.id !== "");
}

/** Label for a credit's type, as FreshBooks shows it. */
export function creditTypeLabel(type: unknown): string {
  if (isOverpaymentCreditType(type)) return "Overpayment";
  const t = String(type ?? "")
    .trim()
    .toLowerCase();
  if (t === "prepayment") return "Prepayment";
  return "Credit Note";
}
