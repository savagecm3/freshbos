/**
 * Settings → Accounting → Lock Date (FreshBooks "lock your books"): transactions dated on or before
 * the lock date can't be added, edited or deleted, so the numbers of a closed period (a filed tax
 * return, a year end handed to the accountant) can't change underneath you. Clear the date to unlock.
 *
 * Enforced on what people do through the API (create, update, delete and the record actions). Money
 * that arrives on its own (a Stripe payment) is dated today and is never blocked. Schedules that catch
 * up on missed dates (recurring invoices, recurring expenses, retainer periods) skip the dates that
 * fall in the locked period instead of back-dating into it (see `isDateLocked`).
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  billPayments,
  bills,
  creditNotes,
  expenses,
  invoices,
  manualJournalEntries,
  otherIncomes,
  payments,
  taxPayments,
} from "../../db/schema";
import { readSettings } from "../settings-store";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The lock date (YYYY-MM-DD), or null when the books aren't locked. */
export function financialLockDate(db: DatabaseClient): string | null {
  const accounting = readSettings(db).accounting as Record<string, unknown> | undefined;
  const value = String(accounting?.financialLockDate ?? "")
    .trim()
    .slice(0, 10);
  return ISO_DATE.test(value) ? value : null;
}

/** Whether `date` (YYYY-MM-DD…) is on or before the lock date, so nothing may be dated on it. */
export function isDateLocked(db: DatabaseClient, date: string | null | undefined): boolean {
  const lock = financialLockDate(db);
  return Boolean(lock && date && date.slice(0, 10) <= lock);
}

type DateReader = (db: DatabaseClient, sourceId: string) => string | null | undefined;

/** Resources that are transactions in the books, and the date that puts each one in a period. */
const TRANSACTION_DATES: Record<string, { label: string; date: DateReader }> = {
  invoices: {
    label: "invoice",
    date: (db, id) =>
      db.select({ d: invoices.createDate }).from(invoices).where(eq(invoices.sourceId, id)).get()
        ?.d,
  },
  payments: {
    label: "payment",
    date: (db, id) =>
      db.select({ d: payments.date }).from(payments).where(eq(payments.sourceId, id)).get()?.d,
  },
  expenses: {
    label: "expense",
    date: (db, id) =>
      db.select({ d: expenses.date }).from(expenses).where(eq(expenses.sourceId, id)).get()?.d,
  },
  otherIncomes: {
    label: "income",
    date: (db, id) =>
      db
        .select({ d: otherIncomes.date })
        .from(otherIncomes)
        .where(eq(otherIncomes.sourceId, id))
        .get()?.d,
  },
  bills: {
    label: "bill",
    date: (db, id) =>
      db.select({ d: bills.issueDate }).from(bills).where(eq(bills.sourceId, id)).get()?.d,
  },
  billPayments: {
    label: "bill payment",
    date: (db, id) =>
      db
        .select({ d: billPayments.date })
        .from(billPayments)
        .where(eq(billPayments.sourceId, id))
        .get()?.d,
  },
  creditNotes: {
    label: "credit",
    date: (db, id) =>
      db.select({ d: creditNotes.date }).from(creditNotes).where(eq(creditNotes.sourceId, id)).get()
        ?.d,
  },
  manualJournalEntries: {
    label: "journal entry",
    date: (db, id) =>
      db
        .select({ d: manualJournalEntries.userEnteredDate })
        .from(manualJournalEntries)
        .where(eq(manualJournalEntries.sourceId, id))
        .get()?.d,
  },
  taxPayments: {
    label: "tax payment",
    date: (db, id) =>
      db.select({ d: taxPayments.date }).from(taxPayments).where(eq(taxPayments.sourceId, id)).get()
        ?.d,
  },
};
TRANSACTION_DATES.otherIncome = TRANSACTION_DATES.otherIncomes;

export function isLockableResource(resource: string): boolean {
  return resource in TRANSACTION_DATES;
}

/** The date of a transaction record (YYYY-MM-DD), or null for other records or no date. */
export function transactionDate(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null | undefined,
): string | null {
  const entry = TRANSACTION_DATES[resource];
  if (!entry || !sourceId) return null;
  const d = String(entry.date(db, sourceId) ?? "").slice(0, 10);
  return ISO_DATE.test(d) ? d : null;
}

/** Thrown for a change inside the locked period. `status` makes the API answer 409. */
export class BooksLockedError extends Error {
  status = 409;
  constructor(lockDate: string, label: string) {
    super(
      `Your books are locked through ${lockDate}, so this ${label} can't be added, changed or deleted. To change it, move the lock date in Settings → Accounting.`,
    );
    this.name = "BooksLockedError";
  }
}

/** Throws BooksLockedError when the record is a transaction dated on or before the lock date. */
export function assertTransactionUnlocked(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null | undefined,
): void {
  const lock = financialLockDate(db);
  if (!lock) return;
  const date = transactionDate(db, resource, sourceId);
  if (date && date <= lock) {
    throw new BooksLockedError(lock, TRANSACTION_DATES[resource]?.label ?? "transaction");
  }
}
