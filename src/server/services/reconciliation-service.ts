/**
 * Bank reconciliation (FreshBooks: Accounting → Bank Reconciliation).
 *
 * Two parts:
 *  1. Matching. Each bank transaction is accounted for by a record in the books: an expense
 *     (bank_transactions.matched_expense_source_id), an invoice payment, other income, a bill
 *     payment or a sales tax payment or refund (bank_transaction_matches), or it is marked as a transfer, owner's equity or a loan.
 *  2. Reconciling a statement period. Per bank account: pick the statement end date and ending
 *     balance, tick off the transactions that cleared, and finish when the difference is zero.
 *     Finishing locks the period (src/server/repositories/reconciliation-lock.ts); the latest
 *     completed reconciliation of an account can be undone.
 *
 * Sign convention (as everywhere in banking): a bank transaction's amount is positive for money
 * leaving the account (withdrawal, card charge) and negative for money coming in (deposit, card
 * payment). All arithmetic is in integer minor units.
 */
import { and, asc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankConnections,
  bankReconciliationItems,
  bankReconciliations,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  expenses,
  invoices,
  otherIncomes,
  payments,
  taxPayments,
} from "../../db/schema";
import { currencyDecimals, formatMinor, parseMinor, parseScaled } from "../../shared/money";
import { inTransaction } from "../repositories/resources";
import { getBusinessProfile } from "../settings-store";
import {
  assertBankTransactionUnlocked,
  isBankTransactionReconciled,
} from "../repositories/reconciliation-lock";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Records a bank transaction can be matched to. */
export const RECORD_MATCH_TYPES = [
  "expense",
  "payment",
  "other_income",
  "bill_payment",
  "tax_payment",
] as const;
/** Ways to account for a bank transaction that has no record in the books. */
export const MARK_MATCH_TYPES = ["transfer", "owner_equity", "loan"] as const;
export const MATCH_TYPES = [...RECORD_MATCH_TYPES, ...MARK_MATCH_TYPES] as const;
export type MatchType = (typeof MATCH_TYPES)[number];
type RecordMatchType = (typeof RECORD_MATCH_TYPES)[number];

export type TransactionMatch = { type: MatchType; sourceId: string | null; label: string };

export type ReconciliationActor = { userSourceId: string; name: string };

type BankConnectionRow = typeof bankConnections.$inferSelect;
type BankTransactionRow = typeof bankTransactions.$inferSelect;
type ReconciliationRow = typeof bankReconciliations.$inferSelect;

function fail(status: 400 | 404 | 409, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const MARK_LABELS: Record<(typeof MARK_MATCH_TYPES)[number], string> = {
  transfer: "Transfer",
  owner_equity: "Owner's equity",
  loan: "Loan",
};

// ---------------------------------------------------------------------------
// Math (pure)
// ---------------------------------------------------------------------------

/** Credit cards and lines of credit: the balance is what is owed, so charges raise it. */
export function isCreditAccount(accountType: string | null | undefined): boolean {
  return /credit|card|loan|liabilit/i.test(accountType ?? "");
}

export type ReconciliationMath = {
  clearedDepositsMinor: number;
  clearedWithdrawalsMinor: number;
  clearedBalanceMinor: number;
  differenceMinor: number;
};

/**
 * The cleared balance and the difference to the statement's ending balance, in minor units.
 * `clearedAmountsMinor` are bank-transaction amounts (positive = money out).
 *
 * Bank account: cleared balance = opening + deposits − withdrawals.
 * Credit card:  cleared balance = opening + charges − payments (the balance owed).
 */
export function reconciliationMath(input: {
  openingMinor: number;
  endingMinor: number;
  clearedAmountsMinor: number[];
  creditAccount?: boolean;
}): ReconciliationMath {
  let deposits = 0;
  let withdrawals = 0;
  for (const amount of input.clearedAmountsMinor) {
    if (!Number.isSafeInteger(amount)) throw new RangeError("Amounts must be integer minor units");
    if (amount < 0) deposits += -amount;
    else withdrawals += amount;
  }
  const cleared = input.creditAccount
    ? input.openingMinor + withdrawals - deposits
    : input.openingMinor + deposits - withdrawals;
  return {
    clearedDepositsMinor: deposits,
    clearedWithdrawalsMinor: withdrawals,
    clearedBalanceMinor: cleared,
    differenceMinor: input.endingMinor - cleared,
  };
}

/** Parses a user-entered balance ("1234.56", "-20", 15) into minor units, or throws a 400. */
export function parseBalanceMinor(value: unknown, decimals: number, field: string): number {
  if (value === null || value === undefined || value === "")
    throw fail(400, `${field} is required`);
  const text = typeof value === "number" ? String(value) : String(value).replaceAll(",", "").trim();
  const scaled = parseScaled(text, decimals);
  if (scaled === null) throw fail(400, `${field} must be a number`);
  const minor = Number(scaled);
  if (!Number.isSafeInteger(minor)) throw fail(400, `${field} is too large`);
  return minor;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function requireDate(value: unknown, field: string): string {
  const text = typeof value === "string" ? value.trim().slice(0, 10) : "";
  if (!ISO_DATE.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`)))
    throw fail(400, `${field} must be a date (YYYY-MM-DD)`);
  return text;
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

function connectionCurrency(db: DatabaseClient, conn: BankConnectionRow): string {
  return (conn.currencyCode || getBusinessProfile(db).currency || "USD").toUpperCase();
}

function getConnection(db: DatabaseClient, sourceId: string): BankConnectionRow {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, sourceId))
    .get();
  if (!conn) throw fail(404, "Bank account not found");
  return conn;
}

function getTransaction(db: DatabaseClient, sourceId: string): BankTransactionRow {
  const tx = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, sourceId))
    .get();
  if (!tx) throw fail(404, "Bank transaction not found");
  return tx;
}

function getReconciliationRow(db: DatabaseClient, sourceId: string): ReconciliationRow {
  const rec = db
    .select()
    .from(bankReconciliations)
    .where(eq(bankReconciliations.sourceId, sourceId))
    .get();
  if (!rec) throw fail(404, "Reconciliation not found");
  return rec;
}

function accountReconciliations(db: DatabaseClient, connectionSourceId: string) {
  return db
    .select()
    .from(bankReconciliations)
    .where(eq(bankReconciliations.bankConnectionSourceId, connectionSourceId))
    .orderBy(asc(bankReconciliations.statementEndDate), asc(bankReconciliations.createdAt))
    .all();
}

function latestCompleted(recs: ReconciliationRow[], exceptId?: string) {
  const done = recs.filter((r) => r.status === "completed" && r.sourceId !== exceptId);
  return done.length ? done[done.length - 1] : null;
}

/** The earliest date the account is reconciled from: the start date of its first reconciliation. */
function reconciliationFloor(recs: ReconciliationRow[]): string | null {
  return recs.length ? (recs[0].statementStartDate ?? null) : null;
}

type RecordInfo = {
  sourceId: string;
  /** Always positive: the size of the money movement. */
  amountMinor: number;
  /** Money coming into the account (a tax refund); otherwise the type's usual direction. */
  moneyIn?: boolean;
  currencyCode: string;
  date: string;
  label: string;
};

/** A live (not deleted) record of a matchable type, or null. */
function loadRecord(
  db: DatabaseClient,
  type: RecordMatchType,
  sourceId: string,
  baseCurrency: string,
  decimals = 2,
): RecordInfo | null {
  const cur = (c: string | null | undefined) => (c || baseCurrency).toUpperCase();
  if (type === "expense") {
    const e = db.select().from(expenses).where(eq(expenses.sourceId, sourceId)).get();
    if (!e || e.visibilityState === 1) return null;
    return {
      sourceId,
      amountMinor: parseMinor(e.amount, decimals),
      currencyCode: cur(e.currencyCode),
      date: (e.date ?? "").slice(0, 10),
      label: `Expense${e.vendor ? ` — ${e.vendor}` : ""}`,
    };
  }
  if (type === "payment") {
    const p = db.select().from(payments).where(eq(payments.sourceId, sourceId)).get();
    if (!p || p.visibilityState === 1 || p.fromCredit) return null;
    const inv = p.invoiceSourceId
      ? db
          .select({ number: invoices.invoiceNumber })
          .from(invoices)
          .where(eq(invoices.sourceId, p.invoiceSourceId))
          .get()
      : undefined;
    return {
      sourceId,
      amountMinor: parseMinor(p.amount, decimals),
      currencyCode: cur(p.currencyCode),
      date: (p.date ?? "").slice(0, 10),
      label: `Payment${inv?.number ? ` — Invoice #${inv.number}` : ""}`,
    };
  }
  if (type === "other_income") {
    const o = db.select().from(otherIncomes).where(eq(otherIncomes.sourceId, sourceId)).get();
    if (!o || o.visibilityState === 1) return null;
    return {
      sourceId,
      amountMinor: parseMinor(o.amount, decimals),
      currencyCode: cur(o.currencyCode),
      date: (o.date ?? "").slice(0, 10),
      label: `Other income${o.sourceName ? ` — ${o.sourceName}` : ""}`,
    };
  }
  if (type === "tax_payment") {
    const t = db.select().from(taxPayments).where(eq(taxPayments.sourceId, sourceId)).get();
    if (!t) return null;
    const refund = t.amountMinor < 0;
    return {
      sourceId,
      // Stored in the currency's own minor units; matching compares in the same units.
      amountMinor: Math.abs(t.amountMinor),
      moneyIn: refund,
      currencyCode: cur(t.currencyCode),
      date: (t.date ?? "").slice(0, 10),
      label: `${refund ? "Sales tax refund" : "Sales tax payment"} — ${t.taxName}`,
    };
  }
  const b = db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
  if (!b || b.visibilityState === 1) return null;
  return {
    sourceId,
    amountMinor: parseMinor(b.amount, decimals),
    currencyCode: cur(b.currencyCode),
    date: (b.date ?? "").slice(0, 10),
    label: "Bill payment",
  };
}

/** How a bank transaction is accounted for, or null when it is unmatched. */
export function transactionMatch(
  db: DatabaseClient,
  tx: BankTransactionRow,
  baseCurrency = getBusinessProfile(db).currency,
): TransactionMatch | null {
  if (tx.matchedExpenseSourceId) {
    const rec = loadRecord(db, "expense", tx.matchedExpenseSourceId, baseCurrency);
    return {
      type: "expense",
      sourceId: tx.matchedExpenseSourceId,
      label: rec?.label ?? "Expense (deleted)",
    };
  }
  const row = db
    .select()
    .from(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, tx.sourceId))
    .get();
  if (!row) return null;
  const type = row.matchType as MatchType;
  if (type in MARK_LABELS) {
    return { type, sourceId: null, label: MARK_LABELS[type as keyof typeof MARK_LABELS] };
  }
  const rec = row.matchSourceId
    ? loadRecord(db, type as RecordMatchType, row.matchSourceId, baseCurrency)
    : null;
  return { type, sourceId: row.matchSourceId, label: rec?.label ?? "Record (deleted)" };
}

/** Source ids of records of `type` already matched to some bank transaction. */
function matchedRecordIds(db: DatabaseClient, type: RecordMatchType): Set<string> {
  if (type === "expense") {
    return new Set(
      db
        .select({ id: bankTransactions.matchedExpenseSourceId })
        .from(bankTransactions)
        .all()
        .flatMap((r) => (r.id ? [r.id] : [])),
    );
  }
  return new Set(
    db
      .select({ id: bankTransactionMatches.matchSourceId })
      .from(bankTransactionMatches)
      .where(eq(bankTransactionMatches.matchType, type))
      .all()
      .flatMap((r) => (r.id ? [r.id] : [])),
  );
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const MONEY_OUT_TYPES: RecordMatchType[] = ["expense", "bill_payment", "tax_payment"];
const MONEY_IN_TYPES: RecordMatchType[] = ["payment", "other_income", "tax_payment"];

/** Whether a record moves money into the account (payments, other income, tax refunds). */
function recordIsMoneyIn(type: RecordMatchType, rec: RecordInfo): boolean {
  if (type === "tax_payment") return Boolean(rec.moneyIn);
  return MONEY_IN_TYPES.includes(type);
}
const CANDIDATE_WINDOW_DAYS = 90;

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/**
 * Records that could stand for a bank transaction: same direction, currency and amount, not
 * matched to another transaction, dated within 90 days. Closest date first.
 */
export function findMatchCandidates(db: DatabaseClient, txSourceId: string) {
  const tx = getTransaction(db, txSourceId);
  const baseCurrency = getBusinessProfile(db).currency;
  const currency = (tx.currencyCode || baseCurrency).toUpperCase();
  const decimals = currencyDecimals(currency);
  const txMinor = parseMinor(tx.amount, decimals);
  const wanted = Math.abs(txMinor);
  const types = txMinor > 0 ? MONEY_OUT_TYPES : MONEY_IN_TYPES;
  const txDate = (tx.date ?? "").slice(0, 10);
  const out: Array<{
    type: RecordMatchType;
    sourceId: string;
    date: string;
    label: string;
    amount: string;
  }> = [];
  for (const type of types) {
    const taken = matchedRecordIds(db, type);
    const ids = recordIds(db, type);
    for (const id of ids) {
      if (taken.has(id)) continue;
      const rec = loadRecord(db, type, id, baseCurrency, decimals);
      if (!rec || rec.currencyCode !== currency || rec.amountMinor !== wanted) continue;
      if (recordIsMoneyIn(type, rec) !== txMinor < 0) continue;
      if (txDate && rec.date && daysBetween(txDate, rec.date) > CANDIDATE_WINDOW_DAYS) continue;
      out.push({
        type,
        sourceId: id,
        date: rec.date,
        label: rec.label,
        amount: formatMinor(rec.amountMinor, decimals),
      });
    }
  }
  out.sort(
    (a, b) =>
      (txDate && a.date ? daysBetween(txDate, a.date) : 1e9) -
      (txDate && b.date ? daysBetween(txDate, b.date) : 1e9),
  );
  return {
    transaction: describeTransaction(db, tx, baseCurrency),
    candidates: out.slice(0, 25),
  };
}

function recordIds(db: DatabaseClient, type: RecordMatchType): string[] {
  const table =
    type === "expense"
      ? expenses
      : type === "payment"
        ? payments
        : type === "other_income"
          ? otherIncomes
          : type === "tax_payment"
            ? taxPayments
            : billPayments;
  return db
    .select({ id: table.sourceId })
    .from(table)
    .all()
    .map((r) => r.id);
}

/** True when an expense was created automatically from this bank transaction by the import. */
function isAutoCreatedExpense(db: DatabaseClient, expenseSourceId: string, txSourceId: string) {
  const e = db.select().from(expenses).where(eq(expenses.sourceId, expenseSourceId)).get();
  return Boolean(
    e &&
    e.visibilityState !== 1 &&
    e.transactionSourceId === txSourceId &&
    e.sourceId.startsWith("local-bank-"),
  );
}

/**
 * Matches a bank transaction to a record, or marks it as a transfer, owner's equity or loan.
 * Replaces any earlier match. As in FreshBooks, when a money-out transaction's expense was created
 * automatically from it and the transaction is now accounted for otherwise, that expense is deleted
 * (it would count the money twice).
 */
export function matchBankTransaction(
  db: DatabaseClient,
  txSourceId: string,
  input: { type: MatchType; sourceId?: string | null },
) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    const baseCurrency = getBusinessProfile(db).currency;
    const currency = (tx.currencyCode || baseCurrency).toUpperCase();
    const decimals = currencyDecimals(currency);
    const txMinor = parseMinor(tx.amount, decimals);
    const { type } = input;
    if (!(MATCH_TYPES as readonly string[]).includes(type)) throw fail(400, "Unknown match type");

    let recordId: string | null = null;
    if ((RECORD_MATCH_TYPES as readonly string[]).includes(type)) {
      const recType = type as RecordMatchType;
      recordId = input.sourceId?.trim() || null;
      if (!recordId) throw fail(400, "sourceId of the record to match is required");
      const moneyOut = txMinor > 0;
      if (moneyOut && !MONEY_OUT_TYPES.includes(recType))
        throw fail(
          400,
          "Money leaving the account can only match an expense, a bill payment or a tax payment",
        );
      if (!moneyOut && !MONEY_IN_TYPES.includes(recType))
        throw fail(400, "Money coming in can only match a payment, other income or a tax refund");
      const rec = loadRecord(db, recType, recordId, baseCurrency, decimals);
      if (!rec) throw fail(404, "Record to match not found");
      if (recordIsMoneyIn(recType, rec) === moneyOut)
        throw fail(
          400,
          moneyOut
            ? "A tax refund is money coming in; it can't match money leaving the account"
            : "A tax payment is money going out; it can't match money coming in",
        );
      if (rec.currencyCode !== currency)
        throw fail(400, `The record is in ${rec.currencyCode}, the transaction in ${currency}`);
      if (rec.amountMinor !== Math.abs(txMinor))
        throw fail(
          400,
          `The record's amount (${formatMinor(rec.amountMinor, decimals)}) doesn't equal the transaction's (${formatMinor(Math.abs(txMinor), decimals)})`,
        );
      const current = transactionMatch(db, tx, baseCurrency);
      const alreadyOurs = current?.type === type && current.sourceId === recordId;
      if (!alreadyOurs && matchedRecordIds(db, recType).has(recordId))
        throw fail(409, "That record is already matched to another bank transaction");
    }

    let deletedExpenseSourceId: string | null = null;
    const oldExpense = tx.matchedExpenseSourceId;
    if (oldExpense && !(type === "expense" && recordId === oldExpense)) {
      if (isAutoCreatedExpense(db, oldExpense, tx.sourceId)) {
        db.update(expenses)
          .set({ visibilityState: 1, updatedAt: new Date().toISOString() })
          .where(eq(expenses.sourceId, oldExpense))
          .run();
        deletedExpenseSourceId = oldExpense;
      }
    }

    db.delete(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, tx.sourceId))
      .run();
    if (type === "expense") {
      db.update(bankTransactions)
        .set({ matchedExpenseSourceId: recordId, status: "imported" })
        .where(eq(bankTransactions.sourceId, tx.sourceId))
        .run();
    } else {
      db.insert(bankTransactionMatches)
        .values({
          bankTransactionSourceId: tx.sourceId,
          matchType: type,
          matchSourceId: recordId,
          createdAt: new Date().toISOString(),
        })
        .run();
      db.update(bankTransactions)
        .set({ matchedExpenseSourceId: null, status: "matched" })
        .where(eq(bankTransactions.sourceId, tx.sourceId))
        .run();
    }
    return {
      transaction: describeTransaction(db, getTransaction(db, tx.sourceId), baseCurrency),
      deletedExpenseSourceId,
    };
  });
}

/** Returns a bank transaction to unmatched. The record it was matched to is kept. */
export function unmatchBankTransaction(db: DatabaseClient, txSourceId: string) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    db.delete(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, tx.sourceId))
      .run();
    db.update(bankTransactions)
      .set({ matchedExpenseSourceId: null, status: "unmatched" })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
    return { transaction: describeTransaction(db, getTransaction(db, tx.sourceId)) };
  });
}

// ---------------------------------------------------------------------------
// Reconciliations
// ---------------------------------------------------------------------------

function describeTransaction(
  db: DatabaseClient,
  tx: BankTransactionRow,
  baseCurrency = getBusinessProfile(db).currency,
) {
  const currency = (tx.currencyCode || baseCurrency).toUpperCase();
  const decimals = currencyDecimals(currency);
  return {
    sourceId: tx.sourceId,
    bankConnectionSourceId: tx.bankConnectionSourceId,
    date: (tx.date ?? "").slice(0, 10),
    merchant: tx.merchant || tx.description || "",
    description: tx.description || "",
    amount: formatMinor(parseMinor(tx.amount, decimals), decimals),
    currencyCode: currency,
    match: transactionMatch(db, tx, baseCurrency),
    reconciled: isBankTransactionReconciled(db, tx.sourceId),
  };
}

function describeAccount(db: DatabaseClient, conn: BankConnectionRow) {
  return {
    sourceId: conn.sourceId,
    institutionName: conn.institutionName || "Bank account",
    accountName: conn.accountName || "",
    accountMask: conn.accountMask || "",
    accountType: conn.accountType || "",
    currencyCode: connectionCurrency(db, conn),
    creditAccount: isCreditAccount(conn.accountType),
  };
}

function itemsOf(db: DatabaseClient, recSourceId: string) {
  return db
    .select()
    .from(bankReconciliationItems)
    .where(eq(bankReconciliationItems.reconciliationSourceId, recSourceId))
    .all();
}

function summarize(rec: ReconciliationRow, amountsMinor: number[], creditAccount: boolean) {
  const decimals = currencyDecimals(rec.currencyCode);
  const m = reconciliationMath({
    openingMinor: rec.openingBalanceMinor,
    endingMinor: rec.endingBalanceMinor,
    clearedAmountsMinor: amountsMinor,
    creditAccount,
  });
  const f = (minor: number) => formatMinor(minor, decimals);
  return {
    openingBalance: f(rec.openingBalanceMinor),
    endingBalance: f(rec.endingBalanceMinor),
    clearedDeposits: f(m.clearedDepositsMinor),
    clearedWithdrawals: f(m.clearedWithdrawalsMinor),
    clearedBalance: f(m.clearedBalanceMinor),
    difference: f(m.differenceMinor),
    differenceMinor: m.differenceMinor,
    balanced: m.differenceMinor === 0,
    clearedCount: amountsMinor.length,
  };
}

function describeHeader(rec: ReconciliationRow, recs: ReconciliationRow[]) {
  const latest = latestCompleted(recs);
  const draft = recs.find((r) => r.status === "in_progress");
  return {
    sourceId: rec.sourceId,
    bankConnectionSourceId: rec.bankConnectionSourceId,
    statementStartDate: rec.statementStartDate,
    statementEndDate: rec.statementEndDate,
    currencyCode: rec.currencyCode,
    status: rec.status as "in_progress" | "completed",
    createdAt: rec.createdAt,
    createdBy: rec.createdBy,
    completedAt: rec.completedAt,
    completedBy: rec.completedBy,
    /** The first reconciliation of the account sets its opening balance and start date. */
    isFirst: recs[0]?.sourceId === rec.sourceId,
    canUndo: rec.status === "completed" && latest?.sourceId === rec.sourceId && !draft,
  };
}

/** Reconciliations of every bank account, newest first, with each account's status. */
export function listReconciliations(db: DatabaseClient) {
  const conns = db.select().from(bankConnections).all();
  const all = db.select().from(bankReconciliations).all();
  const accounts = conns.map((conn) => {
    const recs = all
      .filter((r) => r.bankConnectionSourceId === conn.sourceId)
      .sort((a, b) => a.statementEndDate.localeCompare(b.statementEndDate));
    const last = latestCompleted(recs);
    const draft = recs.find((r) => r.status === "in_progress") ?? null;
    const decimals = currencyDecimals(connectionCurrency(db, conn));
    return {
      ...describeAccount(db, conn),
      lastReconciledDate: last?.statementEndDate ?? null,
      lastEndingBalance: last ? formatMinor(last.endingBalanceMinor, decimals) : null,
      inProgressSourceId: draft?.sourceId ?? null,
    };
  });
  const credit = new Map(conns.map((c) => [c.sourceId, isCreditAccount(c.accountType)]));
  const history = all
    .sort(
      (a, b) =>
        b.statementEndDate.localeCompare(a.statementEndDate) ||
        b.createdAt.localeCompare(a.createdAt),
    )
    .map((rec) => {
      const recs = all
        .filter((r) => r.bankConnectionSourceId === rec.bankConnectionSourceId)
        .sort((a, b) => a.statementEndDate.localeCompare(b.statementEndDate));
      const amounts = itemsOf(db, rec.sourceId).map((i) => i.amountMinor);
      return {
        ...describeHeader(rec, recs),
        summary: summarize(rec, amounts, credit.get(rec.bankConnectionSourceId) ?? false),
      };
    });
  return { accounts, reconciliations: history };
}

/**
 * One reconciliation with its transactions. In progress: every transaction of the account dated on
 * or before the statement end date that no completed reconciliation has cleared, each with
 * `cleared` set when ticked. Completed: the transactions it cleared (the reconciliation report).
 */
export function getReconciliation(db: DatabaseClient, sourceId: string) {
  const rec = getReconciliationRow(db, sourceId);
  const conn = getConnection(db, rec.bankConnectionSourceId);
  const recs = accountReconciliations(db, conn.sourceId);
  const baseCurrency = getBusinessProfile(db).currency;
  const items = itemsOf(db, rec.sourceId);
  const ticked = new Map(items.map((i) => [i.bankTransactionSourceId, i.amountMinor]));
  const candidates = candidateTransactions(db, rec, recs);

  const transactions = candidates.map((tx) => ({
    ...describeTransaction(db, tx, baseCurrency),
    cleared: ticked.has(tx.sourceId),
  }));
  // A completed reconciliation also lists cleared transactions that were since removed from the feed.
  const listed = new Set(candidates.map((t) => t.sourceId));
  const decimals = currencyDecimals(rec.currencyCode);
  for (const item of items) {
    if (listed.has(item.bankTransactionSourceId)) continue;
    transactions.push({
      sourceId: item.bankTransactionSourceId,
      bankConnectionSourceId: conn.sourceId,
      date: "",
      merchant: "(removed from the bank feed)",
      description: "",
      amount: formatMinor(item.amountMinor, decimals),
      currencyCode: rec.currencyCode,
      match: null,
      reconciled: rec.status === "completed",
      cleared: true,
    });
  }
  const amounts =
    rec.status === "completed"
      ? items.map((i) => i.amountMinor)
      : transactions.filter((t) => t.cleared).map((t) => parseMinor(t.amount, decimals));
  const summary = summarize(rec, amounts, isCreditAccount(conn.accountType));
  return {
    reconciliation: describeHeader(rec, recs),
    account: describeAccount(db, conn),
    summary: {
      ...summary,
      unmatchedClearedCount: transactions.filter((t) => t.cleared && !t.match).length,
    },
    transactions,
  };
}

/** Bank transactions that belong on a reconciliation's list (see getReconciliation). */
function candidateTransactions(
  db: DatabaseClient,
  rec: ReconciliationRow,
  recs: ReconciliationRow[],
): BankTransactionRow[] {
  const floor = reconciliationFloor(recs);
  const mine = new Set(itemsOf(db, rec.sourceId).map((i) => i.bankTransactionSourceId));
  // Cleared in another reconciliation of the account (completed or not).
  const elsewhere = new Set(
    recs
      .filter((r) => r.sourceId !== rec.sourceId)
      .flatMap((r) => itemsOf(db, r.sourceId).map((i) => i.bankTransactionSourceId)),
  );
  return db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, rec.bankConnectionSourceId))
    .all()
    .filter((tx) => {
      if (mine.has(tx.sourceId)) return true;
      const date = (tx.date ?? "").slice(0, 10);
      if (!date || date > rec.statementEndDate) return false;
      if (floor && date < floor) return false;
      if (elsewhere.has(tx.sourceId)) return false;
      // A completed reconciliation lists only what it cleared.
      return rec.status !== "completed";
    })
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id - b.id);
}

export type StartReconciliationInput = {
  bankConnectionSourceId: string;
  statementEndDate: string;
  endingBalance: string | number;
  /** First reconciliation of the account only. Later ones open with the last ending balance. */
  openingBalance?: string | number | null;
  /** First reconciliation of the account only: transactions before it are not reconciled. */
  statementStartDate?: string | null;
};

/** Starts a reconciliation for a statement period. One in progress per account at a time. */
export function startReconciliation(
  db: DatabaseClient,
  input: StartReconciliationInput,
  actor: ReconciliationActor | null,
) {
  const sourceId = inTransaction(db, () => {
    const conn = getConnection(db, input.bankConnectionSourceId);
    const currency = connectionCurrency(db, conn);
    const decimals = currencyDecimals(currency);
    const recs = accountReconciliations(db, conn.sourceId);
    if (recs.some((r) => r.status === "in_progress"))
      throw fail(
        409,
        "This account already has a reconciliation in progress. Finish or delete it first.",
      );
    const endDate = requireDate(input.statementEndDate, "statementEndDate");
    const endingMinor = parseBalanceMinor(input.endingBalance, decimals, "endingBalance");
    const last = latestCompleted(recs);
    let openingMinor: number;
    let startDate: string | null;
    if (last) {
      if (endDate <= last.statementEndDate)
        throw fail(
          400,
          `The statement must end after the last reconciled statement (${last.statementEndDate})`,
        );
      openingMinor = last.endingBalanceMinor;
      startDate = nextDay(last.statementEndDate);
    } else {
      openingMinor =
        input.openingBalance === undefined ||
        input.openingBalance === null ||
        input.openingBalance === ""
          ? 0
          : parseBalanceMinor(input.openingBalance, decimals, "openingBalance");
      startDate = input.statementStartDate
        ? requireDate(input.statementStartDate, "statementStartDate")
        : null;
      if (startDate && startDate > endDate)
        throw fail(400, "The statement start date must be on or before its end date");
    }
    const now = new Date().toISOString();
    const id = `rec-${crypto.randomUUID()}`;
    db.insert(bankReconciliations)
      .values({
        sourceId: id,
        bankConnectionSourceId: conn.sourceId,
        statementStartDate: startDate,
        statementEndDate: endDate,
        openingBalanceMinor: openingMinor,
        endingBalanceMinor: endingMinor,
        currencyCode: currency,
        status: "in_progress",
        createdAt: now,
        createdBy: actor?.name ?? null,
        updatedAt: now,
      })
      .run();
    return id;
  });
  return getReconciliation(db, sourceId);
}

function requireDraft(rec: ReconciliationRow) {
  if (rec.status !== "in_progress")
    throw fail(409, "This reconciliation is completed. Undo it to make changes.");
}

export type UpdateReconciliationInput = {
  statementEndDate?: string;
  endingBalance?: string | number;
  openingBalance?: string | number;
  statementStartDate?: string | null;
};

/** Changes a reconciliation in progress. Ticked transactions now after the end date are unticked. */
export function updateReconciliation(
  db: DatabaseClient,
  sourceId: string,
  input: UpdateReconciliationInput,
) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    const decimals = currencyDecimals(rec.currencyCode);
    const recs = accountReconciliations(db, rec.bankConnectionSourceId);
    const isFirst = recs[0]?.sourceId === rec.sourceId;
    const patch: Partial<ReconciliationRow> = { updatedAt: new Date().toISOString() };
    if (input.endingBalance !== undefined)
      patch.endingBalanceMinor = parseBalanceMinor(input.endingBalance, decimals, "endingBalance");
    if (input.openingBalance !== undefined || input.statementStartDate !== undefined) {
      if (!isFirst)
        throw fail(
          400,
          "Only the first reconciliation of an account sets its opening balance and start date",
        );
      if (input.openingBalance !== undefined)
        patch.openingBalanceMinor = parseBalanceMinor(
          input.openingBalance,
          decimals,
          "openingBalance",
        );
      if (input.statementStartDate !== undefined)
        patch.statementStartDate = input.statementStartDate
          ? requireDate(input.statementStartDate, "statementStartDate")
          : null;
    }
    if (input.statementEndDate !== undefined) {
      const endDate = requireDate(input.statementEndDate, "statementEndDate");
      const last = latestCompleted(recs, rec.sourceId);
      if (last && endDate <= last.statementEndDate)
        throw fail(
          400,
          `The statement must end after the last reconciled statement (${last.statementEndDate})`,
        );
      patch.statementEndDate = endDate;
    }
    const start =
      patch.statementStartDate !== undefined ? patch.statementStartDate : rec.statementStartDate;
    const end = patch.statementEndDate ?? rec.statementEndDate;
    if (isFirst && start && start > end)
      throw fail(400, "The statement start date must be on or before its end date");
    db.update(bankReconciliations)
      .set(patch)
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();

    // Untick what no longer belongs in the period.
    for (const item of itemsOf(db, sourceId)) {
      const tx = db
        .select({ date: bankTransactions.date })
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, item.bankTransactionSourceId))
        .get();
      const date = (tx?.date ?? "").slice(0, 10);
      if (!tx || date > end || (isFirst && start && date < start)) {
        db.delete(bankReconciliationItems)
          .where(
            and(
              eq(bankReconciliationItems.reconciliationSourceId, sourceId),
              eq(bankReconciliationItems.bankTransactionSourceId, item.bankTransactionSourceId),
            ),
          )
          .run();
      }
    }
  });
  return getReconciliation(db, sourceId);
}

/** Ticks (cleared = true) or unticks transactions in a reconciliation in progress. */
export function setCleared(
  db: DatabaseClient,
  sourceId: string,
  transactionSourceIds: string[],
  cleared: boolean,
) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    const recs = accountReconciliations(db, rec.bankConnectionSourceId);
    const allowed = new Set(candidateTransactions(db, rec, recs).map((t) => t.sourceId));
    const decimals = currencyDecimals(rec.currencyCode);
    for (const txId of new Set(transactionSourceIds)) {
      if (!cleared) {
        db.delete(bankReconciliationItems)
          .where(
            and(
              eq(bankReconciliationItems.reconciliationSourceId, sourceId),
              eq(bankReconciliationItems.bankTransactionSourceId, txId),
            ),
          )
          .run();
        continue;
      }
      if (!allowed.has(txId))
        throw fail(400, `Transaction ${txId} isn't in this statement period for this account`);
      const tx = getTransaction(db, txId);
      db.insert(bankReconciliationItems)
        .values({
          reconciliationSourceId: sourceId,
          bankTransactionSourceId: txId,
          amountMinor: parseMinor(tx.amount, decimals),
        })
        .onConflictDoNothing()
        .run();
    }
    db.update(bankReconciliations)
      .set({ updatedAt: new Date().toISOString() })
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();
  });
  return getReconciliation(db, sourceId);
}

/**
 * Finishes a reconciliation: the difference must be zero and every cleared transaction must be
 * accounted for in the books (matched, or marked as a transfer, owner's equity or loan). The
 * cleared transactions and the records they match are then locked.
 */
export function completeReconciliation(
  db: DatabaseClient,
  sourceId: string,
  actor: ReconciliationActor | null,
) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    const decimals = currencyDecimals(rec.currencyCode);
    // Snapshot the amounts the period cleared with.
    for (const item of itemsOf(db, sourceId)) {
      const tx = getTransaction(db, item.bankTransactionSourceId);
      db.update(bankReconciliationItems)
        .set({ amountMinor: parseMinor(tx.amount, decimals) })
        .where(
          and(
            eq(bankReconciliationItems.reconciliationSourceId, sourceId),
            eq(bankReconciliationItems.bankTransactionSourceId, item.bankTransactionSourceId),
          ),
        )
        .run();
    }
    const detail = getReconciliation(db, sourceId);
    if (!detail.summary.balanced)
      throw fail(
        409,
        `The difference must be ${formatMinor(0, decimals)} to finish (it is ${detail.summary.difference})`,
      );
    if (detail.summary.unmatchedClearedCount > 0)
      throw fail(
        409,
        `${detail.summary.unmatchedClearedCount} cleared transaction${detail.summary.unmatchedClearedCount === 1 ? " isn't" : "s aren't"} matched. Match each one to a record, or mark it as a transfer, owner's equity or loan.`,
      );
    const now = new Date().toISOString();
    db.update(bankReconciliations)
      .set({
        status: "completed",
        completedAt: now,
        completedBy: actor?.name ?? null,
        updatedAt: now,
      })
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();
  });
  return getReconciliation(db, sourceId);
}

/**
 * Undoes a completed reconciliation: it goes back to in progress, with its ticks kept, and its
 * transactions and records are unlocked. Only the account's latest completed reconciliation can be
 * undone, and only when the account has no other reconciliation in progress.
 */
export function undoReconciliation(db: DatabaseClient, sourceId: string) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    if (rec.status !== "completed")
      throw fail(409, "Only a completed reconciliation can be undone");
    const recs = accountReconciliations(db, rec.bankConnectionSourceId);
    if (latestCompleted(recs)?.sourceId !== rec.sourceId)
      throw fail(409, "Undo the account's later reconciliations first");
    if (recs.some((r) => r.status === "in_progress"))
      throw fail(409, "Delete the reconciliation in progress for this account first");
    db.update(bankReconciliations)
      .set({
        status: "in_progress",
        completedAt: null,
        completedBy: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();
  });
  return getReconciliation(db, sourceId);
}

/** Deletes a reconciliation in progress (completed ones must be undone first). */
export function deleteReconciliation(db: DatabaseClient, sourceId: string) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    db.delete(bankReconciliationItems)
      .where(eq(bankReconciliationItems.reconciliationSourceId, sourceId))
      .run();
    db.delete(bankReconciliations).where(eq(bankReconciliations.sourceId, sourceId)).run();
  });
  return { ok: true as const };
}
