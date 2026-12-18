/**
 * Sales tax payments (FreshBooks: record a sales tax remittance as a journal entry that reduces Sales
 * Taxes Payable, https://support.freshbooks.com/hc/en-us/articles/360047779491).
 *
 * A tax payment is money paid to a tax agency for one tax (GST, VAT, a state sales tax). A refund
 * from the agency (when the tax paid on expenses was more than the tax billed) is a negative amount.
 * In the ledger each one posts Dr Sales Taxes Payable (the tax's sub-account) / Cr Cash, and a refund
 * the reverse (src/server/repositories/ledger.ts), so the Balance Sheet's Sales Taxes Payable falls as
 * tax is remitted.
 *
 * A payment can name the filing period it covers. Reports count it in the period it covers (the
 * period end), or on its payment date when no period is given, so the Sales Tax Summary's Net Tax
 * Owing for a quarter, minus the payments for that quarter, leaves the balance still owing.
 *
 * Tax payments follow the lock date (Settings → Accounting) and can be matched to a bank transaction
 * in bank reconciliation; once that reconciliation is finished their amount, date and currency are
 * locked and they can't be deleted. All money is integer minor units.
 */
import { and, desc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankTransactionMatches, bankTransactions, taxPayments } from "../../db/schema";
import { currencyDecimals, formatMinor, parseScaled } from "../../shared/money";
import { getBusinessProfile } from "../settings-store";
import { BooksLockedError, assertTransactionUnlocked, financialLockDate } from "./lock-date";
import {
  assertRecordDeletable,
  assertRecordUpdatable,
  isRecordReconciled,
} from "./reconciliation-lock";
import { inTransaction } from "./resources";

export type TaxPaymentRow = typeof taxPayments.$inferSelect;

export type TaxPayment = {
  sourceId: string;
  taxName: string;
  date: string;
  /** Decimal amount in the currency ("150.00"); negative for a refund. */
  amount: string;
  amountMinor: number;
  currencyCode: string;
  periodStart: string | null;
  periodEnd: string | null;
  reference: string | null;
  notes: string | null;
  /** Matched to a bank transaction in bank reconciliation. */
  matched: boolean;
  /** Matched to a bank transaction in a finished reconciliation (amount, date and currency locked). */
  reconciled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type TaxPaymentInput = {
  taxName?: string;
  date?: string;
  amount?: string | number;
  currencyCode?: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  reference?: string | null;
  notes?: string | null;
};

function fail(status: 400 | 404 | 409, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function requireDate(value: unknown, field: string): string {
  const v = typeof value === "string" ? value.trim().slice(0, 10) : "";
  if (!isRealDate(v)) throw fail(400, `${field} must be a date (YYYY-MM-DD)`);
  return v;
}

function optionalDate(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  return requireDate(value, field);
}

function optionalText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const v = String(value).trim();
  return v ? v.slice(0, max) : null;
}

/** Parses a user-entered amount ("150", "-20.50") into minor units of the currency. */
export function parseTaxPaymentAmount(value: unknown, currencyCode: string): number {
  const decimals = currencyDecimals(currencyCode);
  const text =
    typeof value === "number"
      ? String(value)
      : String(value ?? "")
          .replaceAll(",", "")
          .trim();
  if (!text) throw fail(400, "Amount is required");
  const scaled = parseScaled(text, decimals);
  if (scaled === null) throw fail(400, "Amount must be a number");
  const minor = Number(scaled);
  if (!Number.isSafeInteger(minor)) throw fail(400, "Amount is too large");
  if (minor === 0) throw fail(400, "Amount can't be zero");
  return minor;
}

/** The date a tax payment counts on in reports: the end of the period it covers, else its date. */
export function taxPaymentReportDate(p: Pick<TaxPaymentRow, "date" | "periodEnd">): string {
  return (p.periodEnd || p.date).slice(0, 10);
}

/** The amount as a decimal number for the ledger and reports (exact for the currency's decimals). */
export function taxPaymentAmount(p: Pick<TaxPaymentRow, "amountMinor" | "currencyCode">): number {
  return Number(formatMinor(p.amountMinor, currencyDecimals(p.currencyCode)));
}

function describe(db: DatabaseClient, row: TaxPaymentRow): TaxPayment {
  const matched = Boolean(
    db
      .select({ id: bankTransactionMatches.bankTransactionSourceId })
      .from(bankTransactionMatches)
      .where(
        and(
          eq(bankTransactionMatches.matchType, "tax_payment"),
          eq(bankTransactionMatches.matchSourceId, row.sourceId),
        ),
      )
      .get(),
  );
  return {
    sourceId: row.sourceId,
    taxName: row.taxName,
    date: row.date,
    amount: formatMinor(row.amountMinor, currencyDecimals(row.currencyCode)),
    amountMinor: row.amountMinor,
    currencyCode: row.currencyCode,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    reference: row.reference,
    notes: row.notes,
    matched,
    reconciled: matched && isRecordReconciled(db, "taxPayments", row.sourceId),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function loadRow(db: DatabaseClient, sourceId: string): TaxPaymentRow {
  const row = db.select().from(taxPayments).where(eq(taxPayments.sourceId, sourceId)).get();
  if (!row) throw fail(404, "Tax payment not found");
  return row;
}

/** Every tax payment, newest first. */
export function listTaxPayments(db: DatabaseClient): TaxPayment[] {
  return db
    .select()
    .from(taxPayments)
    .orderBy(desc(taxPayments.date), desc(taxPayments.createdAt))
    .all()
    .map((r) => describe(db, r));
}

export function getTaxPayment(db: DatabaseClient, sourceId: string): TaxPayment {
  return describe(db, loadRow(db, sourceId));
}

function assertDateUnlocked(db: DatabaseClient, date: string) {
  const lock = financialLockDate(db);
  if (lock && date <= lock) throw new BooksLockedError(lock, "tax payment");
}

type Normalized = Omit<TaxPaymentRow, "sourceId" | "createdAt" | "createdBy" | "updatedAt">;

function normalize(db: DatabaseClient, input: TaxPaymentInput, existing?: TaxPaymentRow) {
  const has = (k: keyof TaxPaymentInput) => input[k] !== undefined;
  const taxName = has("taxName") ? optionalText(input.taxName, 100) : (existing?.taxName ?? null);
  if (!taxName) throw fail(400, "Choose the tax this payment is for");
  const date = has("date") ? requireDate(input.date, "Date") : existing?.date;
  if (!date) throw fail(400, "Date must be a date (YYYY-MM-DD)");
  const currencyRaw = has("currencyCode")
    ? String(input.currencyCode ?? "")
        .trim()
        .toUpperCase()
    : (existing?.currencyCode ?? "");
  const currencyCode = currencyRaw || getBusinessProfile(db).currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) throw fail(400, "Currency must be a 3-letter code");
  const amountMinor =
    has("amount") || !existing
      ? parseTaxPaymentAmount(input.amount, currencyCode)
      : existing.amountMinor;
  const periodStart = has("periodStart")
    ? optionalDate(input.periodStart, "Period start")
    : (existing?.periodStart ?? null);
  const periodEnd = has("periodEnd")
    ? optionalDate(input.periodEnd, "Period end")
    : (existing?.periodEnd ?? null);
  if (periodStart && !periodEnd) throw fail(400, "Give the end of the period this payment covers");
  if (periodStart && periodEnd && periodStart > periodEnd)
    throw fail(400, "The period start must be on or before the period end");
  const out: Normalized = {
    taxName,
    date,
    amountMinor,
    currencyCode,
    periodStart,
    periodEnd,
    reference: has("reference")
      ? optionalText(input.reference, 200)
      : (existing?.reference ?? null),
    notes: has("notes") ? optionalText(input.notes, 2000) : (existing?.notes ?? null),
  };
  return out;
}

export function createTaxPayment(
  db: DatabaseClient,
  input: TaxPaymentInput,
  actor?: { userSourceId: string } | null,
): TaxPayment {
  return inTransaction(db, () => {
    const values = normalize(db, input);
    assertDateUnlocked(db, values.date);
    const now = new Date().toISOString();
    const sourceId = `taxpay-${crypto.randomUUID()}`;
    db.insert(taxPayments)
      .values({
        ...values,
        sourceId,
        createdAt: now,
        createdBy: actor?.userSourceId ?? null,
        updatedAt: now,
      })
      .run();
    return getTaxPayment(db, sourceId);
  });
}

export function updateTaxPayment(
  db: DatabaseClient,
  sourceId: string,
  input: TaxPaymentInput,
): TaxPayment {
  return inTransaction(db, () => {
    const existing = loadRow(db, sourceId);
    assertTransactionUnlocked(db, "taxPayments", sourceId);
    const values = normalize(db, input, existing);
    assertDateUnlocked(db, values.date);
    const decimals = currencyDecimals(existing.currencyCode);
    assertRecordUpdatable(
      db,
      "taxPayments",
      sourceId,
      {
        amount: formatMinor(existing.amountMinor, decimals),
        date: existing.date,
        currencyCode: existing.currencyCode,
      },
      {
        amount: formatMinor(values.amountMinor, currencyDecimals(values.currencyCode)),
        date: values.date,
        currencyCode: values.currencyCode,
      },
    );
    db.update(taxPayments)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(eq(taxPayments.sourceId, sourceId))
      .run();
    return getTaxPayment(db, sourceId);
  });
}

/** Deletes a tax payment. A bank transaction matched to it goes back to unmatched. */
export function deleteTaxPayment(db: DatabaseClient, sourceId: string): { deleted: true } {
  return inTransaction(db, () => {
    loadRow(db, sourceId);
    assertTransactionUnlocked(db, "taxPayments", sourceId);
    assertRecordDeletable(db, "taxPayments", sourceId);
    const matches = db
      .select({ id: bankTransactionMatches.bankTransactionSourceId })
      .from(bankTransactionMatches)
      .where(
        and(
          eq(bankTransactionMatches.matchType, "tax_payment"),
          eq(bankTransactionMatches.matchSourceId, sourceId),
        ),
      )
      .all();
    for (const m of matches) {
      db.delete(bankTransactionMatches)
        .where(eq(bankTransactionMatches.bankTransactionSourceId, m.id))
        .run();
      db.update(bankTransactions)
        .set({ status: "unmatched" })
        .where(eq(bankTransactions.sourceId, m.id))
        .run();
    }
    db.delete(taxPayments).where(eq(taxPayments.sourceId, sourceId)).run();
    return { deleted: true as const };
  });
}
