// Client balance helpers computed from the app's own invoices and credit notes
// (never from imported FreshBooks rawJson balances). All sums are in integer cents.
import type { GenericRow, InvoiceRow } from "../../lib/api";
import { fromMinor, toMinor } from "../../../shared/business";

export type CurrencyCents = Map<string, number>;

export type ClientBalances = {
  outstanding: CurrencyCents;
  overdue: CurrencyCents;
  draft: CurrencyCents;
  credit: CurrencyCents;
  /** Total billed on non-draft invoices. */
  billed: CurrencyCents;
};

function emptyBalances(): ClientBalances {
  return {
    outstanding: new Map(),
    overdue: new Map(),
    draft: new Map(),
    credit: new Map(),
    billed: new Map(),
  };
}

function add(m: CurrencyCents, cur: string, cents: number) {
  if (!cents) return;
  m.set(cur, (m.get(cur) ?? 0) + cents);
}

export function invoiceIsActive(inv: InvoiceRow): boolean {
  const st = (inv.status ?? "").toLowerCase();
  return (inv.visibilityState ?? 0) === 0 && st !== "deleted";
}

export function invoiceIsDraft(inv: InvoiceRow): boolean {
  return (inv.status ?? "").toLowerCase() === "draft";
}

export function invoiceIsPaid(inv: InvoiceRow): boolean {
  const st = (inv.status ?? "").toLowerCase();
  const ps = (inv.paymentStatus ?? "").toLowerCase();
  return st === "paid" || ps === "paid" || ps === "auto-paid";
}

/** Amount still owed on an invoice, in cents. */
export function invoiceOutstandingCents(inv: InvoiceRow): number {
  if (invoiceIsDraft(inv) || invoiceIsPaid(inv)) return 0;
  const out = inv.outstanding;
  if (out !== null && out !== undefined && out !== "") return Math.max(0, toMinor(out));
  return Math.max(0, toMinor(inv.amount));
}

export function invoiceIsOverdue(inv: InvoiceRow, today: string): boolean {
  if (invoiceOutstandingCents(inv) <= 0) return false;
  if ((inv.status ?? "").toLowerCase() === "overdue") return true;
  return Boolean(inv.dueDate && inv.dueDate < today);
}

/** Remaining (unapplied) credit on a credit note, in cents. */
export function creditRemainingCents(cn: GenericRow): number {
  const st = (cn.status ?? "").toLowerCase();
  if (st === "applied" || st === "deleted" || st === "void") return 0;
  const remaining = (cn as unknown as { remainingAmount?: string | null }).remainingAmount;
  const v =
    remaining !== null && remaining !== undefined && remaining !== ""
      ? remaining
      : (cn.balance ?? cn.amount);
  return Math.max(0, toMinor(v));
}

/** Per-client balances, grouped by currency. */
export function computeClientBalances(
  invoices: InvoiceRow[],
  creditNotes: GenericRow[],
  today: string,
  fallbackCurrency: (clientId: string) => string,
): Map<string, ClientBalances> {
  const byClient = new Map<string, ClientBalances>();
  const get = (cid: string) => {
    let b = byClient.get(cid);
    if (!b) {
      b = emptyBalances();
      byClient.set(cid, b);
    }
    return b;
  };
  for (const inv of invoices) {
    if (!inv.clientSourceId || !invoiceIsActive(inv)) continue;
    const cur = (inv.currencyCode || fallbackCurrency(inv.clientSourceId)).toUpperCase();
    const b = get(inv.clientSourceId);
    if (invoiceIsDraft(inv)) {
      add(b.draft, cur, toMinor(inv.amount));
      continue;
    }
    add(b.billed, cur, toMinor(inv.amount));
    const out = invoiceOutstandingCents(inv);
    add(b.outstanding, cur, out);
    if (invoiceIsOverdue(inv, today)) add(b.overdue, cur, out);
  }
  for (const cn of creditNotes) {
    if (!cn.clientSourceId) continue;
    const vis = (cn as unknown as { visibilityState?: number | null }).visibilityState ?? 0;
    if (vis !== 0) continue;
    const cur = (cn.currencyCode || fallbackCurrency(cn.clientSourceId)).toUpperCase();
    add(get(cn.clientSourceId).credit, cur, creditRemainingCents(cn));
  }
  return byClient;
}

export function sumCents(m: CurrencyCents | undefined, currency?: string): number {
  if (!m) return 0;
  if (currency) return m.get(currency.toUpperCase()) ?? 0;
  let total = 0;
  for (const v of m.values()) total += v;
  return total;
}

export function centsToAmount(cents: number): number {
  return fromMinor(cents);
}
