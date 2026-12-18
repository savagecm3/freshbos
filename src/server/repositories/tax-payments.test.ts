/**
 * Sales tax payments (remittances and refunds), the Tax Payments report, and how they reconcile
 * with the Sales Tax Summary, the ledger, the lock date and bank reconciliation. Also the Profit
 * and Loss comparison with an earlier period.
 *
 * Books (USD, calendar year):
 *   2025-11-10 invoice 1 × 500 + 13% GST = 565 (GST 65)
 *   2026-02-10 invoice 1 × 1000 + 13% GST = 1130 (GST 130)
 *   2026-02-11 expense 226.00 incl. 13% GST -> GST 26.00, cost 200.00
 *   Q1 2026 Sales Tax Summary: GST billed 130 − paid 26 = 104 owing.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { writeSettingsSection } from "../settings-store";
import {
  completeReconciliation,
  findMatchCandidates,
  matchBankTransaction,
  setCleared,
  startReconciliation,
} from "../services/reconciliation-service";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource } from "./resources";
import {
  createTaxPayment,
  deleteTaxPayment,
  getTaxPayment,
  listTaxPayments,
  parseTaxPaymentAmount,
  updateTaxPayment,
} from "./tax-payments";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const Q1 = { start: "2026-01-01", end: "2026-03-31" };
const any = (v: unknown) => v as Record<string, any>;
const actor = { userSourceId: "u1", name: "Jane Example" };

function books() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  createTypedResource(db, "taxes", { name: "GST", amount: "13", number: "123456789" });
  const c = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  createTypedResource(db, "invoices", {
    clientSourceId: c.sourceId,
    status: "sent",
    createDate: "2025-11-10",
    lines: [{ name: "Design", qty: 1, unitCost: 500, taxName1: "GST", taxPercent1: 13 }],
  });
  createTypedResource(db, "invoices", {
    clientSourceId: c.sourceId,
    status: "sent",
    createDate: "2026-02-10",
    lines: [{ name: "Design", qty: 1, unitCost: 1000, taxName1: "GST", taxPercent1: 13 }],
  });
  const office = any(createTypedResource(db, "expenseCategories", { category: "Office" }));
  createTypedResource(db, "expenses", {
    vendor: "Paper Co",
    categorySourceId: office.sourceId,
    amount: 226,
    date: "2026-02-11",
    taxName1: "GST",
    taxPercent1: 13,
  });
  return db;
}

function card(report: Report, label: string): number {
  const c = report.summaryCards?.find((x) => x.label === label);
  if (!c) throw new Error(`card ${label} not in ${report.summaryCards?.map((x) => x.label)}`);
  return Number(c.value);
}

function row(report: Report, label: string | RegExp) {
  const r = report.rows.find((x) =>
    typeof label === "string" ? x.label === label : label.test(x.label),
  );
  if (!r) throw new Error(`row ${label} not in ${report.rows.map((x) => x.label).join(" | ")}`);
  return r.cells;
}

function expectStatus(fn: () => unknown, status: number, message?: RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, "expected an error").toBeTruthy();
  expect((caught as { status?: number }).status).toBe(status);
  if (message) expect((caught as Error).message).toMatch(message);
}

/** Sales Taxes Payable on the balance sheet (a liability, so credit − debit). */
function taxPayable(db: ReturnType<typeof books>, asOf: string): number {
  const tb = runReport(db, "trial-balance", { asOf });
  const line = tb.rows.find((r) => /Sales Taxes Payable/.test(r.label) && r.kind !== "section");
  if (!line) return 0;
  // trial balance cells: type, debit, credit
  return Number(line.cells[2] || 0) - Number(line.cells[1] || 0);
}

describe("amounts", () => {
  it("parses into minor units of the currency and refuses zero", () => {
    expect(parseTaxPaymentAmount("104.00", "USD")).toBe(10400);
    expect(parseTaxPaymentAmount("-12.345", "USD")).toBe(-1235);
    expect(parseTaxPaymentAmount("1,500", "JPY")).toBe(1500);
    expectStatus(() => parseTaxPaymentAmount("0", "USD"), 400, /zero/);
    expectStatus(() => parseTaxPaymentAmount("abc", "USD"), 400);
  });
});

describe("recording tax payments", () => {
  it("creates, lists, updates and deletes, and validates the input", () => {
    const db = books();
    const p = createTaxPayment(
      db,
      {
        taxName: "GST",
        date: "2026-04-20",
        amount: "104",
        periodStart: "2026-01-01",
        periodEnd: "2026-03-31",
        reference: "CONF-1",
      },
      actor,
    );
    expect(p).toMatchObject({
      taxName: "GST",
      amount: "104.00",
      amountMinor: 10400,
      currencyCode: "USD",
      matched: false,
      reconciled: false,
    });
    expect(listTaxPayments(db)).toHaveLength(1);
    expect(updateTaxPayment(db, p.sourceId, { amount: "100.50" }).amountMinor).toBe(10050);
    expect(getTaxPayment(db, p.sourceId).reference).toBe("CONF-1");

    expectStatus(() => createTaxPayment(db, { taxName: "", date: "2026-04-01", amount: 5 }), 400);
    expectStatus(
      () => createTaxPayment(db, { taxName: "GST", date: "2026-02-30", amount: 5 }),
      400,
    );
    expectStatus(
      () =>
        createTaxPayment(db, {
          taxName: "GST",
          date: "2026-04-01",
          amount: 5,
          periodStart: "2026-03-31",
          periodEnd: "2026-01-01",
        }),
      400,
      /period start/,
    );

    deleteTaxPayment(db, p.sourceId);
    expect(listTaxPayments(db)).toHaveLength(0);
    expectStatus(() => getTaxPayment(db, p.sourceId), 404);
  });

  it("posts Dr Sales Taxes Payable / Cr Cash, and a refund the reverse", () => {
    const db = books();
    // GST payable at the end of Q1: 65 + 130 − 26 = 169.
    expect(taxPayable(db, "2026-03-31")).toBe(169);
    const cashBefore = card(
      runReport(db, "cash-flow", { start: "2026-01-01", end: "2026-12-31" }),
      "Closing Cash",
    );

    createTaxPayment(db, { taxName: "GST", date: "2026-04-20", amount: "104.00" });
    expect(taxPayable(db, "2026-04-30")).toBe(65);
    createTaxPayment(db, { taxName: "GST", date: "2026-05-02", amount: "-5.25" });
    expect(taxPayable(db, "2026-05-31")).toBe(70.25);

    const cf = runReport(db, "cash-flow", { start: "2026-01-01", end: "2026-12-31" });
    expect(card(cf, "Closing Cash")).toBe(cashBefore - 104 + 5.25);

    // The books still balance, and tax payments never touch profit.
    const tb = runReport(db, "trial-balance", { asOf: "2026-12-31" });
    const total = tb.rows.find((r) => r.kind === "total")!;
    expect(total.cells[1]).toBe(total.cells[2]);
    expect(card(runReport(db, "profit-loss", Q1), "Net Profit (USD)")).toBe(800);
  });
});

describe("reports", () => {
  it("the Sales Tax Summary and the Tax Payments report agree on what is left to pay", () => {
    const db = books();
    const summary0 = runReport(db, "tax-summary", Q1);
    // rate, taxable, billed, paid, net owing, tax payments, balance owing
    expect(row(summary0, /^GST/)).toEqual(["13%", 1000, 130, 26, 104, 0, 104]);

    // Paid in April for Q1 (counted in Q1), plus a partial payment dated in Q1 with no period.
    createTaxPayment(db, {
      taxName: "GST",
      date: "2026-04-20",
      amount: "80.10",
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
    createTaxPayment(db, { taxName: "GST", date: "2026-03-15", amount: "20.00" });
    // Q4 2025's payment is not Q1's.
    createTaxPayment(db, {
      taxName: "GST",
      date: "2026-01-15",
      amount: "65",
      periodStart: "2025-10-01",
      periodEnd: "2025-12-31",
    });

    const summary = runReport(db, "tax-summary", Q1);
    expect(row(summary, /^GST/)).toEqual(["13%", 1000, 130, 26, 104, 100.1, 3.9]);
    expect(card(summary, "Tax Payments")).toBe(100.1);
    expect(card(summary, "Balance Owing")).toBe(3.9);

    const report = runReport(db, "tax-payments", Q1);
    expect(report.rows.filter((r) => r.kind === "line")).toHaveLength(2);
    expect(row(report, "Total GST")[4]).toBe(100.1);
    expect(card(report, "Net Tax Owing")).toBe(card(summary, "Net Tax Owing"));
    expect(card(report, "Tax Payments")).toBe(card(summary, "Tax Payments"));
    expect(card(report, "Balance Owing")).toBe(3.9);

    // Q4 2025: 65 billed, 65 paid.
    const q4 = runReport(db, "tax-summary", { start: "2025-10-01", end: "2025-12-31" });
    expect(card(q4, "Balance Owing")).toBe(0);
  });

  it("compares the Profit and Loss with the previous year, side by side", () => {
    const db = books();
    const pl = runReport(db, "profit-loss", {
      start: "2026-01-01",
      end: "2026-12-31",
      compare: "previous-year",
    });
    expect(pl.comparePeriod).toMatchObject({ start: "2025-01-01", end: "2025-12-31" });
    expect(pl.columns.map((c) => c.label)).toEqual([
      "",
      expect.stringContaining("2026"),
      expect.stringContaining("2025"),
      "Change",
      "% Change",
    ]);
    // income 1000 vs 500; expenses 200 vs 0; net 800 vs 500
    expect(row(pl, "Total Income")).toEqual([1000, 500, 500, "+100%"]);
    expect(row(pl, "Total Expenses")).toEqual([200, 0, 200, "—"]);
    expect(row(pl, "Net Profit (USD)")).toEqual([800, 500, 300, "+60%"]);
    expect(card(pl, "Net Profit Change")).toBe(300);

    // Each column equals the plain report for that period.
    const last = runReport(db, "profit-loss", { start: "2025-01-01", end: "2025-12-31" });
    expect(card(last, "Net Profit (USD)")).toBe(500);
  });

  it("compares with the previous period and ignores an unknown compare mode", () => {
    const db = books();
    const q1 = runReport(db, "profit-loss", { ...Q1, compare: "previous-period" });
    expect(q1.comparePeriod).toMatchObject({ start: "2025-10-01", end: "2025-12-31" });
    expect(row(q1, "Total Income")).toEqual([1000, 500, 500, "+100%"]);
    const plain = runReport(db, "profit-loss", { ...Q1, compare: "nonsense" });
    expect(plain.comparePeriod).toBeUndefined();
  });
});

describe("lock date", () => {
  it("blocks adding, changing or deleting a tax payment in the locked period", () => {
    const db = books();
    const p = createTaxPayment(db, { taxName: "GST", date: "2026-04-20", amount: "104" });
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-04-30" });
    expectStatus(
      () => createTaxPayment(db, { taxName: "GST", date: "2026-04-01", amount: "1" }),
      409,
      /locked/,
    );
    expectStatus(() => updateTaxPayment(db, p.sourceId, { amount: "1" }), 409, /locked/);
    expectStatus(() => deleteTaxPayment(db, p.sourceId), 409, /locked/);
    // Moving a later payment into the locked period is refused too.
    const later = createTaxPayment(db, { taxName: "GST", date: "2026-05-20", amount: "1" });
    expectStatus(() => updateTaxPayment(db, later.sourceId, { date: "2026-04-15" }), 409);
  });
});

describe("bank reconciliation", () => {
  function bank(db: ReturnType<typeof books>) {
    db.insert(schema.bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        accountType: "checking",
        currencyCode: "USD",
        status: "manual",
        rawJson: {},
      })
      .run();
    const tx = (sourceId: string, date: string, amount: string) =>
      db
        .insert(schema.bankTransactions)
        .values({
          sourceId,
          bankConnectionSourceId: "acct-1",
          date,
          merchant: "Tax Agency",
          description: "",
          amount,
          currencyCode: "USD",
          status: "unmatched",
          rawJson: {},
        })
        .run();
    tx("tx-out", "2026-04-21", "104.00"); // money out
    tx("tx-in", "2026-05-03", "-5.25"); // money in
  }

  it("matches a payment to money out and a refund to money in, and locks them once reconciled", () => {
    const db = books();
    bank(db);
    const pay = createTaxPayment(db, { taxName: "GST", date: "2026-04-20", amount: "104" });
    const refund = createTaxPayment(db, { taxName: "GST", date: "2026-05-02", amount: "-5.25" });

    const outCandidates = findMatchCandidates(db, "tx-out").candidates;
    expect(outCandidates.map((c) => [c.type, c.sourceId])).toEqual([["tax_payment", pay.sourceId]]);
    const inCandidates = findMatchCandidates(db, "tx-in").candidates;
    expect(inCandidates.map((c) => [c.type, c.sourceId])).toEqual([
      ["tax_payment", refund.sourceId],
    ]);
    expectStatus(
      () => matchBankTransaction(db, "tx-in", { type: "tax_payment", sourceId: pay.sourceId }),
      400,
    );

    matchBankTransaction(db, "tx-out", { type: "tax_payment", sourceId: pay.sourceId });
    matchBankTransaction(db, "tx-in", { type: "tax_payment", sourceId: refund.sourceId });
    expect(getTaxPayment(db, pay.sourceId)).toMatchObject({ matched: true, reconciled: false });

    const rec = startReconciliation(
      db,
      {
        bankConnectionSourceId: "acct-1",
        statementStartDate: "2026-04-01",
        statementEndDate: "2026-05-31",
        openingBalance: "1000.00",
        endingBalance: "901.25",
      },
      actor,
    ).reconciliation.sourceId;
    setCleared(db, rec, ["tx-out", "tx-in"], true);
    completeReconciliation(db, rec, actor);

    expect(getTaxPayment(db, pay.sourceId).reconciled).toBe(true);
    expectStatus(
      () => updateTaxPayment(db, pay.sourceId, { amount: "100" }),
      409,
      /reconciliation/,
    );
    expectStatus(() => deleteTaxPayment(db, pay.sourceId), 409, /reconciliation/);
    // Notes stay editable.
    expect(updateTaxPayment(db, pay.sourceId, { notes: "Filed online" }).notes).toBe(
      "Filed online",
    );
  });

  it("deleting a matched (not reconciled) payment unmatches its bank transaction", () => {
    const db = books();
    bank(db);
    const pay = createTaxPayment(db, { taxName: "GST", date: "2026-04-20", amount: "104" });
    matchBankTransaction(db, "tx-out", { type: "tax_payment", sourceId: pay.sourceId });
    deleteTaxPayment(db, pay.sourceId);
    const tx = db
      .select()
      .from(schema.bankTransactions)
      .where(eq(schema.bankTransactions.sourceId, "tx-out"))
      .get();
    expect(tx?.status).toBe("unmatched");
    expect(
      db
        .select()
        .from(schema.bankTransactionMatches)
        .where(eq(schema.bankTransactionMatches.bankTransactionSourceId, "tx-out"))
        .get(),
    ).toBeUndefined();
  });
});
