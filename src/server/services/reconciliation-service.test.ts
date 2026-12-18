import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import { loadLedgerLines } from "../repositories/ledger";
import { deleteTypedResource, updateTypedResource } from "../repositories/resources";
import {
  assertBankTransactionUnlocked,
  isRecordReconciled,
} from "../repositories/reconciliation-lock";
import {
  completeReconciliation,
  deleteReconciliation,
  findMatchCandidates,
  getReconciliation,
  listReconciliations,
  matchBankTransaction,
  parseBalanceMinor,
  reconciliationMath,
  setCleared,
  startReconciliation,
  undoReconciliation,
  unmatchBankTransaction,
  updateReconciliation,
} from "./reconciliation-service";

let sqlite: Database.Database;
let db: DatabaseClient;
const actor = { userSourceId: "u1", name: "Jane Example" };

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  addAccount("acct-1");
});

afterEach(() => sqlite.close());

function addAccount(sourceId: string, accountType = "checking") {
  db.insert(schema.bankConnections)
    .values({
      sourceId,
      institutionName: "Example Bank",
      accountName: "Operating",
      accountType,
      currencyCode: "USD",
      status: "manual",
      rawJson: {},
    })
    .run();
}

/** Positive amount = money out, negative = money in. */
function addTx(sourceId: string, date: string, amount: string, account = "acct-1") {
  db.insert(schema.bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId: account,
      date,
      merchant: `Merchant ${sourceId}`,
      description: "",
      amount,
      currencyCode: "USD",
      status: "unmatched",
      rawJson: {},
    })
    .run();
}

function addExpense(sourceId: string, date: string, amount: string, transactionSourceId?: string) {
  db.insert(schema.expenses)
    .values({
      sourceId,
      vendor: "Acme Supplies",
      amount,
      currencyCode: "USD",
      date,
      transactionSourceId: transactionSourceId ?? null,
      visibilityState: 0,
      rawJson: {},
    })
    .run();
}

function addPayment(sourceId: string, date: string, amount: string) {
  db.insert(schema.payments)
    .values({ sourceId, amount, currencyCode: "USD", date, visibilityState: 0, rawJson: {} })
    .run();
}

function statusOf(err: unknown) {
  return (err as { status?: number }).status;
}

function expectError(fn: () => unknown, status: number, message?: RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, "expected an error").toBeTruthy();
  expect(statusOf(caught)).toBe(status);
  if (message) expect((caught as Error).message).toMatch(message);
}

describe("reconciliationMath", () => {
  it("computes the cleared balance and difference of a bank account in minor units", () => {
    // Opening 1,000.00; deposit 250.10; withdrawals 0.10 and 0.20; statement says 1,249.90.
    const m = reconciliationMath({
      openingMinor: 100_000,
      endingMinor: 124_990,
      clearedAmountsMinor: [-25_010, 10, 20],
    });
    expect(m).toEqual({
      clearedDepositsMinor: 25_010,
      clearedWithdrawalsMinor: 30,
      clearedBalanceMinor: 124_980,
      differenceMinor: 10,
    });
    expect(
      reconciliationMath({ openingMinor: 0, endingMinor: -30, clearedAmountsMinor: [10, 20] })
        .differenceMinor,
    ).toBe(0);
  });

  it("treats a credit card balance as what is owed", () => {
    // Owed 500.00; charges 120.00; payment 500.00 → owed 120.00.
    const m = reconciliationMath({
      openingMinor: 50_000,
      endingMinor: 12_000,
      clearedAmountsMinor: [12_000, -50_000],
      creditAccount: true,
    });
    expect(m.clearedBalanceMinor).toBe(12_000);
    expect(m.differenceMinor).toBe(0);
  });

  it("refuses fractional minor units", () => {
    expect(() =>
      reconciliationMath({ openingMinor: 0, endingMinor: 0, clearedAmountsMinor: [0.5] }),
    ).toThrow(RangeError);
  });

  it("parses balances exactly, per currency", () => {
    expect(parseBalanceMinor("1,234.56", 2, "x")).toBe(123_456);
    expect(parseBalanceMinor("1.005", 2, "x")).toBe(101);
    expect(parseBalanceMinor(-20, 2, "x")).toBe(-2_000);
    expect(parseBalanceMinor("1500", 0, "x")).toBe(1_500);
    expectError(() => parseBalanceMinor("abc", 2, "endingBalance"), 400, /endingBalance/);
    expectError(() => parseBalanceMinor("", 2, "endingBalance"), 400, /required/);
  });
});

describe("matching bank transactions", () => {
  it("matches money in to a payment of the same amount, and refuses mismatches", () => {
    addTx("tx-in", "2026-03-05", "-150.00");
    addPayment("pay-1", "2026-03-04", "150.00");
    addPayment("pay-2", "2026-03-04", "149.99");

    const { candidates } = findMatchCandidates(db, "tx-in");
    expect(candidates.map((c) => c.sourceId)).toEqual(["pay-1"]);

    expectError(
      () => matchBankTransaction(db, "tx-in", { type: "payment", sourceId: "pay-2" }),
      400,
      /amount/,
    );
    expectError(
      () => matchBankTransaction(db, "tx-in", { type: "expense", sourceId: "pay-1" }),
      400,
      /Money coming in/,
    );

    const res = matchBankTransaction(db, "tx-in", { type: "payment", sourceId: "pay-1" });
    expect(res.transaction.match).toMatchObject({ type: "payment", sourceId: "pay-1" });

    // A record stands for one bank transaction only.
    addTx("tx-in-2", "2026-03-06", "-150.00");
    expectError(
      () => matchBankTransaction(db, "tx-in-2", { type: "payment", sourceId: "pay-1" }),
      409,
    );
    expect(findMatchCandidates(db, "tx-in-2").candidates).toEqual([]);

    unmatchBankTransaction(db, "tx-in");
    expect(getTx("tx-in").status).toBe("unmatched");
    expect(findMatchCandidates(db, "tx-in-2").candidates.map((c) => c.sourceId)).toEqual(["pay-1"]);
  });

  it("marking an imported charge as a transfer deletes the expense the import created for it", () => {
    addTx("tx-out", "2026-03-05", "80.00");
    addExpense("local-bank-1", "2026-03-05", "80.00", "tx-out");
    db.update(schema.bankTransactions)
      .set({ matchedExpenseSourceId: "local-bank-1" })
      .where(eq(schema.bankTransactions.sourceId, "tx-out"))
      .run();

    const res = matchBankTransaction(db, "tx-out", { type: "transfer" });
    expect(res.deletedExpenseSourceId).toBe("local-bank-1");
    expect(getTx("tx-out").matchedExpenseSourceId).toBeNull();
    const exp = db
      .select()
      .from(schema.expenses)
      .where(eq(schema.expenses.sourceId, "local-bank-1"))
      .get();
    expect(exp?.visibilityState).toBe(1);
  });

  it("posts owner's equity and loans to the ledger, balanced, and transfers not at all", () => {
    addTx("tx-equity", "2026-03-01", "-1000.00");
    addTx("tx-loan-repay", "2026-03-02", "200.00");
    addTx("tx-transfer", "2026-03-03", "50.00");
    matchBankTransaction(db, "tx-equity", { type: "owner_equity" });
    matchBankTransaction(db, "tx-loan-repay", { type: "loan" });
    matchBankTransaction(db, "tx-transfer", { type: "transfer" });

    const lines = loadLedgerLines(db, {
      baseCurrency: "USD",
      invoices: [],
      invoiceLines: [],
      payments: [],
    }).filter((l) => l.detailType === "bank-transaction");
    const by = (name: string) =>
      lines
        .filter((l) => l.accountName === name)
        .map((l) => [l.debitAmount, l.creditAmount] as const);
    expect(by("Cash")).toEqual([
      [1000, 0],
      [0, 200],
    ]);
    expect(by("Owner's Equity")).toEqual([[0, 1000]]);
    expect(by("Loans Payable")).toEqual([[200, 0]]);
    const debits = lines.reduce((s, l) => s + Math.round(l.debitAmount * 100), 0);
    const credits = lines.reduce((s, l) => s + Math.round(l.creditAmount * 100), 0);
    expect(debits).toBe(credits);
  });
});

function getTx(sourceId: string) {
  const tx = db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.sourceId, sourceId))
    .get();
  if (!tx) throw new Error("missing tx");
  return tx;
}

/** March: opening 1,000.00, deposit 500.00 (payment), charge 120.40 (expense), charge 0.10 (transfer). */
function seedMarch() {
  addTx("tx-1", "2026-03-03", "-500.00");
  addTx("tx-2", "2026-03-10", "120.40");
  addTx("tx-3", "2026-03-20", "0.10");
  addTx("tx-april", "2026-04-02", "30.00");
  addPayment("pay-1", "2026-03-02", "500.00");
  addExpense("exp-1", "2026-03-10", "120.40");
  matchBankTransaction(db, "tx-1", { type: "payment", sourceId: "pay-1" });
  matchBankTransaction(db, "tx-2", { type: "expense", sourceId: "exp-1" });
  matchBankTransaction(db, "tx-3", { type: "transfer" });
  return startReconciliation(
    db,
    {
      bankConnectionSourceId: "acct-1",
      statementStartDate: "2026-03-01",
      statementEndDate: "2026-03-31",
      openingBalance: "1000.00",
      endingBalance: "1379.50",
    },
    actor,
  );
}

describe("reconciling a statement period", () => {
  it("lists the period's transactions and reaches a zero difference as they are ticked", () => {
    const started = seedMarch();
    const id = started.reconciliation.sourceId;
    expect(started.transactions.map((t) => t.sourceId)).toEqual(["tx-1", "tx-2", "tx-3"]);
    expect(started.summary).toMatchObject({
      openingBalance: "1000.00",
      clearedBalance: "1000.00",
      difference: "379.50",
      balanced: false,
    });

    const partial = setCleared(db, id, ["tx-1", "tx-2"], true);
    expect(partial.summary).toMatchObject({
      clearedDeposits: "500.00",
      clearedWithdrawals: "120.40",
      clearedBalance: "1379.60",
      difference: "-0.10",
    });
    expectError(() => completeReconciliation(db, id, actor), 409, /difference/i);

    const all = setCleared(db, id, ["tx-3"], true);
    expect(all.summary).toMatchObject({ difference: "0.00", balanced: true, clearedCount: 3 });

    // Only the account's transactions in the period can be ticked.
    expectError(() => setCleared(db, id, ["tx-april"], true), 400);
  });

  it("won't finish while a cleared transaction is unmatched", () => {
    const id = seedMarch().reconciliation.sourceId;
    unmatchBankTransaction(db, "tx-3");
    setCleared(db, id, ["tx-1", "tx-2", "tx-3"], true);
    expectError(() => completeReconciliation(db, id, actor), 409, /1 cleared transaction isn't/);
  });

  it("locks the period on finish and unlocks it on undo", () => {
    const id = seedMarch().reconciliation.sourceId;
    setCleared(db, id, ["tx-1", "tx-2", "tx-3"], true);
    const done = completeReconciliation(db, id, actor);
    expect(done.reconciliation).toMatchObject({
      status: "completed",
      completedBy: "Jane Example",
      canUndo: true,
    });

    // Locked: the transactions, their matches and the matched records' amounts and dates.
    expectError(() => setCleared(db, id, ["tx-1"], false), 409);
    expectError(() => updateReconciliation(db, id, { endingBalance: "1" }), 409);
    expectError(() => deleteReconciliation(db, id), 409);
    expectError(() => unmatchBankTransaction(db, "tx-2"), 409, /completed bank reconciliation/);
    expectError(() => matchBankTransaction(db, "tx-3", { type: "owner_equity" }), 409);
    expectError(() => assertBankTransactionUnlocked(db, "tx-1"), 409);
    expect(isRecordReconciled(db, "payments", "pay-1")).toBe(true);
    expectError(() => deleteTypedResource(db, "expenses", "exp-1"), 409);
    expectError(() => updateTypedResource(db, "expenses", "exp-1", { amount: "99.00" }), 409);
    expectError(() => deleteTypedResource(db, "payments", "pay-1"), 409);
    // Fields that don't change the books stay editable.
    updateTypedResource(db, "expenses", "exp-1", { notes: "Printer paper", amount: "120.40" });

    const undone = undoReconciliation(db, id);
    expect(undone.reconciliation.status).toBe("in_progress");
    expect(undone.summary.clearedCount).toBe(3);
    unmatchBankTransaction(db, "tx-3");
    expect(isRecordReconciled(db, "payments", "pay-1")).toBe(false);
    updateTypedResource(db, "expenses", "exp-1", { amount: "99.00" });
  });

  it("opens the next period with the last ending balance and undoes only the latest", () => {
    const march = seedMarch().reconciliation.sourceId;
    setCleared(db, march, ["tx-1", "tx-2", "tx-3"], true);
    completeReconciliation(db, march, actor);

    expectError(
      () =>
        startReconciliation(
          db,
          { bankConnectionSourceId: "acct-1", statementEndDate: "2026-03-15", endingBalance: 0 },
          actor,
        ),
      400,
      /after the last reconciled statement/,
    );
    const april = startReconciliation(
      db,
      {
        bankConnectionSourceId: "acct-1",
        statementEndDate: "2026-04-30",
        endingBalance: "1349.50",
        openingBalance: "5", // ignored: only the first reconciliation sets the opening balance
      },
      actor,
    );
    expect(april.reconciliation).toMatchObject({
      statementStartDate: "2026-04-01",
      isFirst: false,
    });
    expect(april.summary.openingBalance).toBe("1379.50");
    expect(april.transactions.map((t) => t.sourceId)).toEqual(["tx-april"]);
    expectError(
      () => updateReconciliation(db, april.reconciliation.sourceId, { openingBalance: "1" }),
      400,
    );
    // One reconciliation in progress per account.
    expectError(
      () =>
        startReconciliation(
          db,
          { bankConnectionSourceId: "acct-1", statementEndDate: "2026-05-31", endingBalance: 0 },
          actor,
        ),
      409,
    );

    // March can't be undone while April is in progress, nor once April is completed.
    expectError(() => undoReconciliation(db, march), 409, /in progress/);
    matchBankTransaction(db, "tx-april", { type: "transfer" });
    setCleared(db, april.reconciliation.sourceId, ["tx-april"], true);
    completeReconciliation(db, april.reconciliation.sourceId, actor);
    expectError(() => undoReconciliation(db, march), 409, /later reconciliations/);

    const listed = listReconciliations(db);
    expect(listed.accounts[0]).toMatchObject({
      lastReconciledDate: "2026-04-30",
      lastEndingBalance: "1349.50",
      inProgressSourceId: null,
    });
    expect(listed.reconciliations.map((r) => [r.statementEndDate, r.canUndo])).toEqual([
      ["2026-04-30", true],
      ["2026-03-31", false],
    ]);

    undoReconciliation(db, april.reconciliation.sourceId);
    deleteReconciliation(db, april.reconciliation.sourceId);
    expect(undoReconciliation(db, march).reconciliation.status).toBe("in_progress");
  });

  it("unticks transactions that fall outside a shortened period", () => {
    const id = seedMarch().reconciliation.sourceId;
    setCleared(db, id, ["tx-1", "tx-2", "tx-3"], true);
    const shorter = updateReconciliation(db, id, { statementEndDate: "2026-03-15" });
    expect(shorter.transactions.map((t) => [t.sourceId, t.cleared])).toEqual([
      ["tx-1", true],
      ["tx-2", true],
    ]);
    expect(getReconciliation(db, id).summary.clearedCount).toBe(2);
  });

  it("reconciles a credit card against the balance owed", () => {
    addAccount("card-1", "credit_card");
    addTx("c-1", "2026-03-04", "45.00", "card-1");
    addTx("c-2", "2026-03-20", "-300.00", "card-1");
    matchBankTransaction(db, "c-1", { type: "transfer" });
    matchBankTransaction(db, "c-2", { type: "transfer" });
    const rec = startReconciliation(
      db,
      {
        bankConnectionSourceId: "card-1",
        statementEndDate: "2026-03-31",
        openingBalance: "300.00",
        endingBalance: "45.00",
      },
      actor,
    );
    const ticked = setCleared(db, rec.reconciliation.sourceId, ["c-1", "c-2"], true);
    expect(ticked.account.creditAccount).toBe(true);
    expect(ticked.summary).toMatchObject({ clearedBalance: "45.00", balanced: true });
  });
});
