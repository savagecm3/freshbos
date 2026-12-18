/**
 * The one sales tax calculation behind both the ledger (Sales Taxes Payable) and the Sales Tax
 * Summary, so the two always agree.
 *
 * Every taxed document becomes tax lines, one per tax on the document, in integer minor units:
 *  - an invoice charges the tax on its lines (worked out on the discounted line amounts);
 *  - a credit note reduces it (negative lines), like FreshBooks, on the credit note's date;
 *  - other income charges the tax recorded on it;
 *  - an expense pays tax: only *recoverable* tax is a tax line (a credit against what is owed);
 *    tax that isn't recoverable is part of the expense's cost (see `loadExpenseTaxSplit`);
 *  - a vendor bill pays tax the same way, on its issue date (taxes read by `billTaxes` in
 *    src/server/repositories/bill-tax.ts); its non-recoverable tax stays in the bill's cost.
 *
 * `owedMinor` is the line's effect on the tax owed: positive for tax charged, negative for a
 * credit note or recoverable tax paid. The ledger posts it to the tax's account (credit when
 * positive, debit when negative); the summary adds it up per tax for the period.
 */
import type { DatabaseClient } from "../../db/client";
import {
  bills,
  creditNoteLines,
  creditNotes,
  expenses,
  expenseTaxes,
  otherIncomes,
} from "../../db/schema";
import { toMinor } from "../../shared/business";
import { isOverpaymentCreditType } from "../../shared/credits";
import { documentLineBasesMinor } from "../../shared/document-math";
import { isDiscountableLine } from "../../shared/late-payments";
import type { TaxRules } from "./account-mapping";
import { billTaxes } from "./bill-tax";

export type TaxLineSource = "invoice" | "credit-note" | "other-income" | "expense" | "bill";

export type TaxLine = {
  source: TaxLineSource;
  /** The document's source id (invoice, credit note, other income, expense or bill). */
  sourceId: string;
  /** Document date (YYYY-MM-DD). */
  date: string;
  currencyCode: string;
  taxName: string;
  rate: string | null;
  /** Effect on the tax owed: + tax charged on a sale, − a sales credit or recoverable tax paid. */
  owedMinor: number;
  /** The amount the tax was worked out on, signed like owedMinor's document (− for a credit). */
  taxableMinor: number;
  /**
   * The taxed line this tax is on. Two taxes on one line (GST and PST) share it, and the same
   * taxable amount: a total of taxable sales counts each line once.
   */
  lineKey: string;
};

export type TaxLineInvoice = {
  sourceId: string;
  status: string | null;
  currencyCode: string;
  createDate: string | null;
  visibilityState: number;
};

export type TaxLineInvoiceLine = {
  invoiceSourceId: string;
  taxName1: string | null;
  taxRate1?: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2?: string | null;
  taxAmount2: number;
  /** Line amount after its share of the invoice discount, the base the tax was charged on. */
  discountedAmount?: number;
  amount?: number;
};

const num = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const x = Number(v.replaceAll(",", "").trim());
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>))
    return num((v as Record<string, unknown>).amount);
  return 0;
};

const rateOf = (v: unknown): number => num(v);

/**
 * Each invoice line's discounted base in minor units: the line amount less its share of the invoice
 * discount, allocated exactly as the invoice allocated it (src/shared/document-math.ts), so the bases
 * add up to the invoice's pre-tax amount (total − tax). The tax lines (taxable sales), Item Sales
 * and income by line all use these bases. `lines` are the invoice's own lines, in order; a late fee
 * or import adjustment line (by its name or raw JSON) gets no share of the discount.
 */
export function invoiceLineBasesMinor(
  invoiceAmount: unknown,
  lines: ReadonlyArray<{
    amount: unknown;
    taxAmount1: unknown;
    taxAmount2: unknown;
    name?: unknown;
    rawJson?: unknown;
  }>,
): number[] {
  const taxMinor = lines.reduce(
    (s, l) => s + toMinor(num(l.taxAmount1)) + toMinor(num(l.taxAmount2)),
    0,
  );
  return documentLineBasesMinor(
    lines.map((l) => ({
      amountMinor: toMinor(num(l.amount)),
      discountable: isDiscountableLine(l),
    })),
    toMinor(num(invoiceAmount)) - taxMinor,
  );
}

/** True for an invoice that is in the books (issued, not a draft or deleted). */
export function isPostedInvoice(inv: TaxLineInvoice): boolean {
  if (inv.visibilityState === 1 || !inv.createDate) return false;
  const status = (inv.status ?? "").toLowerCase();
  return status !== "1" && status !== "draft";
}

/** Tax lines charged by invoices, one per tax slot on each line that carries a tax. */
export function invoiceTaxLines(
  invoices: TaxLineInvoice[],
  lines: TaxLineInvoiceLine[],
  baseCurrency: string,
): TaxLine[] {
  const byId = new Map(invoices.filter(isPostedInvoice).map((i) => [i.sourceId, i]));
  const out: TaxLine[] = [];
  lines.forEach((l, lineIndex) => {
    const inv = byId.get(l.invoiceSourceId);
    if (!inv) return;
    const taxableMinor = toMinor(l.discountedAmount ?? l.amount ?? 0);
    const slots: Array<[string | null, string | null | undefined, number]> = [
      [l.taxName1, l.taxRate1, l.taxAmount1],
      [l.taxName2, l.taxRate2, l.taxAmount2],
    ];
    for (const [name, rate, amount] of slots) {
      // A named tax with a rate counts toward the taxable base even when it rounds to nothing.
      if (toMinor(amount) === 0 && !(name?.trim() && rateOf(rate) > 0)) continue;
      out.push({
        source: "invoice",
        sourceId: inv.sourceId,
        date: (inv.createDate ?? "").slice(0, 10),
        currencyCode: (inv.currencyCode || baseCurrency).toUpperCase(),
        taxName: name?.trim() || "Tax",
        rate: rate ?? null,
        owedMinor: toMinor(amount),
        taxableMinor,
        lineKey: `invoice:${inv.sourceId}:${lineIndex}`,
      });
    }
  });
  return out;
}

/** True for a credit note that reduces sales (not a draft, deleted or an overpayment credit). */
export function isSalesCreditNote(cn: typeof creditNotes.$inferSelect): boolean {
  if (cn.visibilityState === 1 || !cn.date) return false;
  if ((cn.v3Status ?? cn.status ?? "").toLowerCase() === "draft") return false;
  return !isOverpaymentCreditType(cn.creditType);
}

/** Tax lines reversed by credit notes (negative), on the credit note's date. */
export function creditNoteTaxLines(db: DatabaseClient, baseCurrency: string): TaxLine[] {
  const notes = new Map(
    db
      .select()
      .from(creditNotes)
      .all()
      .filter(isSalesCreditNote)
      .map((cn) => [cn.sourceId, cn]),
  );
  const out: TaxLine[] = [];
  for (const l of db.select().from(creditNoteLines).all()) {
    const cn = notes.get(l.creditNoteSourceId);
    if (!cn) continue;
    const slots: Array<[string | null, string | null]> = [
      [l.taxName1, l.taxAmount1],
      [l.taxName2, l.taxAmount2],
    ];
    for (const [name, amount] of slots) {
      const minor = toMinor(num(amount));
      if (minor === 0) continue;
      out.push({
        source: "credit-note",
        sourceId: cn.sourceId,
        date: (cn.date ?? "").slice(0, 10),
        currencyCode: (cn.currencyCode || baseCurrency).toUpperCase(),
        taxName: name?.trim() || "Tax",
        rate: null,
        owedMinor: -minor,
        taxableMinor: -toMinor(num(l.amount)),
        lineKey: `credit-note:${cn.sourceId}:${l.id}`,
      });
    }
  }
  return out;
}

/** The taxes recorded on an other-income entry. */
export function otherIncomeTaxes(
  taxesJson: unknown,
): Array<{ name: string; rate: string | null; amountMinor: number }> {
  return (Array.isArray(taxesJson) ? (taxesJson as Array<Record<string, unknown>>) : [])
    .map((t) => ({
      name: String(t.name ?? t.taxName ?? "Tax").trim() || "Tax",
      rate: t.percent ?? t.rate ?? t.taxPercent ?? null,
      amountMinor: toMinor(num(t.amount ?? t.taxAmount)),
    }))
    .map((t) => ({ ...t, rate: t.rate === null ? null : String(t.rate) }))
    .filter((t) => t.amountMinor !== 0);
}

/** Tax lines charged on other income. */
export function otherIncomeTaxLines(db: DatabaseClient, baseCurrency: string): TaxLine[] {
  const out: TaxLine[] = [];
  for (const oi of db.select().from(otherIncomes).all()) {
    if (oi.visibilityState === 1 || !oi.date) continue;
    const taxes = otherIncomeTaxes(oi.taxesJson);
    const taxMinor = taxes.reduce((s, t) => s + t.amountMinor, 0);
    for (const t of taxes) {
      out.push({
        source: "other-income",
        sourceId: oi.sourceId,
        date: oi.date.slice(0, 10),
        currencyCode: (oi.currencyCode || baseCurrency).toUpperCase(),
        taxName: t.name,
        rate: t.rate,
        owedMinor: t.amountMinor,
        taxableMinor: toMinor(num(oi.amount)) - taxMinor,
        lineKey: `other-income:${oi.sourceId}`,
      });
    }
  }
  return out;
}

export type ExpenseTaxSplit = {
  /** Recoverable taxes: claimed back, posted to each tax's account. */
  recoverable: Array<{ name: string; rate: string | null; amountMinor: number }>;
  recoverableMinor: number;
  /** Tax that is part of the expense's cost. */
  nonRecoverableMinor: number;
};

/**
 * Each expense's recorded taxes, split into recoverable tax and tax that is part of the cost. An
 * expense in a locked period is split with the settings recorded when it was locked (#170).
 */
export function loadExpenseTaxSplit(
  db: DatabaseClient,
  rules: TaxRules,
): Map<string, ExpenseTaxSplit> {
  const out = new Map<string, ExpenseTaxSplit>();
  const dates = new Map(
    db
      .select({ sourceId: expenses.sourceId, date: expenses.date })
      .from(expenses)
      .all()
      .map((e) => [e.sourceId, e.date]),
  );
  for (const t of db.select().from(expenseTaxes).all()) {
    const minor = toMinor(num(t.taxAmount));
    if (minor === 0) continue;
    const split = out.get(t.expenseSourceId) ?? {
      recoverable: [],
      recoverableMinor: 0,
      nonRecoverableMinor: 0,
    };
    const name = t.taxName?.trim() || "Tax";
    if (rules.recoverable(name, dates.get(t.expenseSourceId))) {
      split.recoverable.push({ name, rate: t.taxPercent ?? null, amountMinor: minor });
      split.recoverableMinor += minor;
    } else {
      split.nonRecoverableMinor += minor;
    }
    out.set(t.expenseSourceId, split);
  }
  return out;
}

/** Recoverable tax paid on expenses (negative lines). */
export function expenseTaxLines(
  db: DatabaseClient,
  rules: TaxRules,
  baseCurrency: string,
): TaxLine[] {
  const split = loadExpenseTaxSplit(db, rules);
  const out: TaxLine[] = [];
  for (const e of db.select().from(expenses).all()) {
    if (e.visibilityState === 1 || !e.date) continue;
    const s = split.get(e.sourceId);
    if (!s) continue;
    for (const t of s.recoverable) {
      out.push({
        source: "expense",
        sourceId: e.sourceId,
        date: e.date.slice(0, 10),
        currencyCode: (e.currencyCode || baseCurrency).toUpperCase(),
        taxName: t.name,
        rate: t.rate,
        owedMinor: -t.amountMinor,
        taxableMinor: toMinor(num(e.amount)) - s.recoverableMinor - s.nonRecoverableMinor,
        lineKey: `expense:${e.sourceId}`,
      });
    }
  }
  return out;
}

/** True for a bill that is in the books (issued, not a draft or deleted), as the ledger posts it. */
export function isPostedBill(b: typeof bills.$inferSelect): boolean {
  return (
    b.visibilityState !== 1 && Boolean(b.issueDate) && (b.status ?? "").toLowerCase() !== "draft"
  );
}

/** Recoverable tax paid on vendor bills (negative lines), on the bill's issue date. */
export function billTaxLines(db: DatabaseClient, rules: TaxRules, baseCurrency: string): TaxLine[] {
  const out: TaxLine[] = [];
  for (const b of db.select().from(bills).all()) {
    if (!isPostedBill(b)) continue;
    const taxes = billTaxes(b.rawJson);
    const taxMinor = taxes.reduce((s, t) => s + t.amountMinor, 0);
    for (const t of taxes) {
      if (!rules.recoverable(t.name, b.issueDate)) continue;
      out.push({
        source: "bill",
        sourceId: b.sourceId,
        date: (b.issueDate ?? "").slice(0, 10),
        currencyCode: (b.currencyCode || baseCurrency).toUpperCase(),
        taxName: t.name,
        rate: t.percent,
        owedMinor: -t.amountMinor,
        taxableMinor: toMinor(num(b.amount)) - taxMinor,
        lineKey: `bill:${b.sourceId}`,
      });
    }
  }
  return out;
}

/** Every tax line, from every taxed document. */
export function loadTaxLines(
  db: DatabaseClient,
  opts: {
    baseCurrency: string;
    invoices: TaxLineInvoice[];
    invoiceLines: TaxLineInvoiceLine[];
    rules: TaxRules;
  },
): TaxLine[] {
  const base = opts.baseCurrency.toUpperCase();
  return [
    ...invoiceTaxLines(opts.invoices, opts.invoiceLines, base),
    ...creditNoteTaxLines(db, base),
    ...otherIncomeTaxLines(db, base),
    ...expenseTaxLines(db, opts.rules, base),
    ...billTaxLines(db, opts.rules, base),
  ];
}

/** Tax lines grouped by document, keyed `${source}:${sourceId}` (what the ledger posts per entry). */
export function groupTaxLines(lines: TaxLine[]): Map<string, TaxLine[]> {
  const out = new Map<string, TaxLine[]>();
  for (const l of lines) {
    const key = `${l.source}:${l.sourceId}`;
    const list = out.get(key) ?? [];
    list.push(l);
    out.set(key, list);
  }
  return out;
}
