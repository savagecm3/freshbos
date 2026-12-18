/**
 * One place for how income and expenses are measured, so the Profit and Loss
 * report, the dashboard, revenue reports and the ledger all agree.
 *
 * - Income is always net of sales tax (tax collected is a liability, not income).
 * - Accrual basis: an invoice's income is its pre-tax amount.
 * - Cash basis: a payment's income is its share of the invoice's pre-tax amount,
 *   allocated in whole cents over the invoice's payments in date order
 *   (src/server/repositories/cash-allocation.ts), so a partial payment carries a
 *   proportional share of tax and a fully paid invoice carries exactly its net and tax.
 * - Expenses: recoverable tax recorded on an expense is excluded from its cost; tax
 *   that isn't recoverable is part of the cost. Each tax can be set either way; a
 *   tax that isn't follows the business setting (recoverable by default).
 *
 * All arithmetic is done in integer minor units.
 */
import type { DatabaseClient } from "../../db/client";
import { fromMinor, toMinor } from "../../shared/business";
import { loadTaxRules } from "./account-mapping";
import { allocateCash } from "./cash-allocation";
import type { CashDocument, CashStep } from "./cash-allocation";
import { loadExpenseTaxSplit } from "./tax-lines";

export type IncomeInvoice = { amount: number; netAmount: number };

/** Accrual-basis income for an invoice: its amount excluding sales tax. */
export function invoiceIncome(inv: IncomeInvoice): number {
  return inv.netAmount;
}

/** Money received against an invoice (a payment), or paid back on a credit note (a refund, negative). */
export type CashReceipt = {
  /** Unique across receipts (a payment's source id, or a refund key). */
  id: string;
  invoiceSourceId: string | null;
  date: string;
  amount: number;
};

/**
 * Cash-basis income and tax for every receipt (#172): each invoice's receipts, in date order,
 * share out its pre-tax amount and tax in whole cents, up to the invoice's total: what is paid
 * beyond it (`excessMinor`) is an overpayment, client credit rather than income or tax (#68). A
 * receipt with no known invoice is all income. `byEntry` has each receipt's step (netMinor = income, taxMinor = sales tax);
 * `byInvoice` has each invoice's allocation, for splitting tax over its tax lines.
 */
export function allocateInvoiceCash(
  invoiceById: Map<string, IncomeInvoice>,
  receipts: CashReceipt[],
): { byInvoice: Map<string, CashDocument>; byEntry: Map<string, CashStep> } {
  const grouped = new Map<string, CashReceipt[]>();
  const byEntry = new Map<string, CashStep>();
  for (const r of receipts) {
    const inv = r.invoiceSourceId ? invoiceById.get(r.invoiceSourceId) : undefined;
    if (!inv || !r.invoiceSourceId) {
      const [step] = allocateCash(0, 0, [
        { id: r.id, date: r.date, amountMinor: toMinor(r.amount) },
      ]).steps;
      byEntry.set(r.id, step);
      continue;
    }
    const list = grouped.get(r.invoiceSourceId) ?? [];
    list.push(r);
    grouped.set(r.invoiceSourceId, list);
  }
  const byInvoice = new Map<string, CashDocument>();
  for (const [invoiceId, list] of grouped) {
    const inv = invoiceById.get(invoiceId)!;
    const doc = allocateCash(
      toMinor(inv.amount),
      toMinor(inv.netAmount),
      list.map((r) => ({
        id: r.id,
        date: (r.date ?? "").slice(0, 10),
        amountMinor: toMinor(r.amount),
      })),
      { capAtTotal: true },
    );
    byInvoice.set(invoiceId, doc);
    for (const step of doc.steps) byEntry.set(step.id, step);
  }
  return { byInvoice, byEntry };
}

/** Cash-basis income of one receipt from `allocateInvoiceCash` (the whole amount when not allocated). */
export function receiptIncome(byEntry: Map<string, CashStep>, id: string, amount: number): number {
  const step = byEntry.get(id);
  return step ? fromMinor(step.netMinor) : amount;
}

/**
 * Recoverable tax per expense, in minor units: the tax on it that is claimed back. Each tax's own
 * Recoverable setting decides; a tax without one follows the business setting (`recoverableByDefault`).
 */
export function loadRecoverableExpenseTaxMinor(
  db: DatabaseClient,
  recoverableByDefault: boolean,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, split] of loadExpenseTaxSplit(db, loadTaxRules(db, recoverableByDefault)))
    out.set(id, split.recoverableMinor);
  return out;
}

/** The cost of an expense for profit and loss purposes: its amount less its recoverable tax. */
export function expenseCost(amount: number, recoverableTaxMinor: number): number {
  return fromMinor(toMinor(amount) - recoverableTaxMinor);
}
