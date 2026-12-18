/**
 * Report math on one small, fully worked-out set of books (USD, calendar fiscal year 2024).
 *
 *   I1  sent 2024-02-10, due 2024-03-10: 2 × 100 at 10% VAT, 10% discount
 *       subtotal 200, discount 20, taxable 180, VAT 18, amount 198 (net 180)
 *   I2  sent 2024-03-05, due 2024-12-15: 1 × 50, no tax -> 50
 *   Excluded from USD totals: a 1000 draft, a 70 EUR invoice and a deleted 300 invoice.
 *   P1  2024-02-20: 99 on I1 (half of it: cash income 99 × 180/198 = 90.00, VAT 9.00)
 *   P2  2024-04-01: 20 on I2 (cash income 20.00)
 *   E1  2024-02-11: 113.00 paid incl. 13% VAT -> VAT 13.00, cost 100.00 (Office)
 *   E2  2024-02-12: 40.00, no tax, COGS category (Materials)
 *
 *   Accrual P&L: income 230, COGS 40, gross profit 190, expenses 100, net profit 90
 *   Cash P&L:    income 110, COGS 40, gross profit 70,  expenses 100, net profit -30
 *   Balance sheet 2024-12-31: AR 198 + 50 − 99 − 20 = 129; cash 99 + 20 − 113 − 40 = −34;
 *     assets 95; VAT payable 18 − 13 = 5; current year earnings 90; liabilities + equity 95.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource, deleteTypedResource } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const any = (v: unknown) => v as Record<string, any>;

function books() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const c = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  const i1 = any(
    createTypedResource(db, "invoices", {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: "2024-02-10",
      dueDate: "2024-03-10",
      discountValue: 10,
      lines: [{ name: "Design", qty: 2, unitCost: 100, taxName1: "VAT", taxPercent1: 10 }],
    }),
  );
  const i2 = any(
    createTypedResource(db, "invoices", {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: "2024-03-05",
      dueDate: "2024-12-15",
      lines: [{ name: "Hosting", qty: 1, unitCost: 50 }],
    }),
  );
  createTypedResource(db, "invoices", {
    clientSourceId: c.sourceId,
    createDate: "2024-03-06",
    lines: [{ name: "Draft", qty: 1, unitCost: 1000 }],
  });
  createTypedResource(db, "invoices", {
    clientSourceId: c.sourceId,
    status: "sent",
    currencyCode: "EUR",
    createDate: "2024-03-07",
    lines: [{ name: "Euro work", qty: 1, unitCost: 70 }],
  });
  const gone = any(
    createTypedResource(db, "invoices", {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: "2024-03-08",
      lines: [{ name: "Gone", qty: 1, unitCost: 300 }],
    }),
  );
  deleteTypedResource(db, "invoices", gone.sourceId);

  createTypedResource(db, "payments", {
    invoiceSourceId: i1.sourceId,
    amount: 99,
    date: "2024-02-20",
  });
  createTypedResource(db, "payments", {
    invoiceSourceId: i2.sourceId,
    amount: 20,
    date: "2024-04-01",
  });

  const office = any(createTypedResource(db, "expenseCategories", { category: "Office" }));
  const materials = any(
    createTypedResource(db, "expenseCategories", { category: "Materials", isCogs: true }),
  );
  createTypedResource(db, "expenses", {
    vendor: "Paper Co",
    categorySourceId: office.sourceId,
    amount: 113,
    date: "2024-02-11",
    taxName1: "VAT",
    taxPercent1: 13,
  });
  createTypedResource(db, "expenses", {
    vendor: "Lumber Co",
    categorySourceId: materials.sourceId,
    amount: 40,
    date: "2024-02-12",
  });
  return { db, client: c, i1, i2 };
}

function card(report: Report, label: string): number {
  const c = report.summaryCards?.find((x) => x.label === label);
  if (!c)
    throw new Error(`card ${label} not in ${report.summaryCards?.map((x) => x.label).join(", ")}`);
  return Number(c.value);
}

function row(report: Report, label: string | RegExp) {
  const r = report.rows.find((x) =>
    typeof label === "string" ? x.label === label : label.test(x.label),
  );
  if (!r) throw new Error(`row ${label} not in ${report.rows.map((x) => x.label).join(" | ")}`);
  return r.cells;
}

describe("profit and loss", () => {
  it("accrual: income is billed invoices net of tax; drafts, deleted and other currencies are left out", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", YEAR);
    expect(pl.accountingMethod).toBe("accrual");
    expect(card(pl, "Total Income")).toBe(230);
    expect(card(pl, "Cost of Goods Sold")).toBe(40);
    // Expense tax is recoverable by default, so E1 costs 100, not 113.
    expect(card(pl, "Total Expenses")).toBe(100);
    expect(card(pl, "Net Profit (USD)")).toBe(90);
  });

  it("cash: income is payments received, net of their share of tax", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, method: "cash" });
    expect(pl.accountingMethod).toBe("cash");
    expect(card(pl, "Total Income")).toBe(110);
    expect(card(pl, "Net Profit (USD)")).toBe(-30);
    // The ":cash" suffix on the type selects the same method.
    expect(card(runReport(db, "profit-loss:cash", YEAR), "Total Income")).toBe(110);
  });

  it("only counts activity inside the period", () => {
    const { db } = books();
    const feb = runReport(db, "profit-loss", { start: "2024-02-01", end: "2024-02-29" });
    // Only I1 (net 180) was issued in February; both expenses were.
    expect(card(feb, "Total Income")).toBe(180);
    expect(card(feb, "Net Profit (USD)")).toBe(40);
    const april = runReport(db, "profit-loss", {
      start: "2024-04-01",
      end: "2024-04-30",
      method: "cash",
    });
    expect(card(april, "Total Income")).toBe(20);
  });

  it("reports each currency on its own", () => {
    const { db } = books();
    const eur = runReport(db, "profit-loss", { ...YEAR, currency: "EUR" });
    expect(eur.currency).toBe("EUR");
    expect(card(eur, "Total Income")).toBe(70);
    expect(card(eur, "Total Expenses")).toBe(0);
    expect(eur.availableCurrencies).toEqual(expect.arrayContaining(["USD", "EUR"]));
  });

  it("counts the full expense, tax included, when expense tax is not recoverable", () => {
    const { db } = books();
    db.update(schema.businessSettings)
      .set({ rawJson: { expenseTaxRecoverable: false } })
      .run();
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Total Expenses")).toBe(113);
    expect(card(pl, "Net Profit (USD)")).toBe(77);
  });
});

describe("ledger-based statements", () => {
  it("trial balance debits equal credits", () => {
    const { db } = books();
    const tb = runReport(db, "trial-balance", { asOf: "2024-12-31" });
    expect(card(tb, "Total Debits")).toBeGreaterThan(0);
    expect(card(tb, "Total Debits")).toBe(card(tb, "Total Credits"));
  });

  it("balance sheet: receivables, cash, tax payable and earnings add up", () => {
    const { db } = books();
    const bs = runReport(db, "balance-sheet", { asOf: "2024-12-31" });
    expect(row(bs, /^Accounts Receivable/)[0]).toBe(129);
    expect(row(bs, /^Cash/)[0]).toBe(-34);
    expect(row(bs, "Total Assets")[0]).toBe(95);
    expect(row(bs, /^Sales Taxes Payable/)[0]).toBe(5);
    expect(row(bs, "Current Year Earnings")[0]).toBe(90);
    expect(row(bs, "Total Liabilities")[0]).toBe(5);
    expect(row(bs, "Total Equity")[0]).toBe(90);
  });

  it("current year earnings on the balance sheet match accrual net profit for the fiscal year", () => {
    const { db } = books();
    const bs = runReport(db, "balance-sheet", { asOf: "2024-12-31" });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(row(bs, "Current Year Earnings")[0]).toBe(card(pl, "Net Profit (USD)"));
  });

  it("closes prior years into retained earnings and keeps balancing", () => {
    const { db } = books();
    const bs = runReport(db, "balance-sheet", { asOf: "2025-06-30" });
    expect(row(bs, /^Retained Earnings/)[0]).toBe(90);
    expect(row(bs, "Current Year Earnings")[0]).toBe(0);
    expect(row(bs, "Total Assets")[0]).toBe(95);
    expect(row(bs, /^Total Liabilities & Equity/)[0]).toBe(95);
  });

  it("an as-of date before any activity shows nothing", () => {
    const { db } = books();
    const bs = runReport(db, "balance-sheet", { asOf: "2023-12-31" });
    expect(row(bs, "Total Assets")[0]).toBe(0);
    expect(row(bs, "Total Equity")[0]).toBe(0);
  });
});

describe("sales tax summary", () => {
  it("accrual: tax billed on invoices issued in the period minus tax paid on expenses", () => {
    const { db } = books();
    const tax = runReport(db, "tax-summary", YEAR);
    const vat = row(tax, "VAT");
    // cells: rate, taxable invoiced, taxes billed, taxes paid, net owing
    expect(vat[2]).toBe(18);
    expect(vat[3]).toBe(13);
    expect(vat[4]).toBe(5);
    expect(card(tax, "Net Tax Owing")).toBe(5);
    // Total invoiced includes the untaxed invoice: 198 + 50.
    expect(card(tax, "Total Invoiced")).toBe(248);
  });

  it("cash: tax billed in proportion to what was paid in the period", () => {
    const { db } = books();
    const tax = runReport(db, "tax-summary", { ...YEAR, method: "cash" });
    // Half of I1 was paid: 9.00 of its 18.00 VAT.
    expect(row(tax, "VAT")[2]).toBe(9);
  });
});

describe("receivables reports", () => {
  it("payments collected lists each payment in the period", () => {
    const { db } = books();
    const pc = runReport(db, "payments-collected", YEAR);
    expect(card(pc, "Total Collected")).toBe(119);
    expect(card(pc, "Payment Count")).toBe(2);
    expect(
      card(
        runReport(db, "payments-collected", { start: "2024-03-01", end: "2024-12-31" }),
        "Total Collected",
      ),
    ).toBe(20);
  });

  it("accounts aging puts each unpaid balance in the bucket for its days past due", () => {
    const { db } = books();
    const aging = runReport(db, "accounts-aging", { asOf: "2024-12-31" });
    // I1: 99 outstanding, due 2024-03-10 (296 days late) -> 90+. I2: 30 outstanding, due 2024-12-15 (16 days) -> 1–30.
    const acme = row(aging, "Acme Inc.");
    expect(acme).toEqual([0, 30, 0, 0, 99, 129]);
    expect(card(aging, "Total Outstanding")).toBe(129);

    // Before I2 is due it is current.
    const early = row(runReport(db, "accounts-aging", { asOf: "2024-12-15" }), "Acme Inc.");
    expect(early[0]).toBe(30);
  });
});

describe("reports agree with each other", () => {
  it("revenue by client matches P&L income for both methods", () => {
    const { db } = books();
    expect(card(runReport(db, "revenue-by-client", YEAR), "Total Revenue")).toBe(230);
    expect(
      card(runReport(db, "revenue-by-client", { ...YEAR, method: "cash" }), "Total Revenue"),
    ).toBe(110);
  });

  it("cash flow: money in is payments received, money out is expenses paid, net matches the cash account", () => {
    const { db } = books();
    const cf = runReport(db, "cash-flow", YEAR);
    expect(card(cf, "Total Cash In")).toBe(119);
    expect(card(cf, "Total Cash Out")).toBe(153);
    expect(card(cf, "Net Cash Flow")).toBe(-34);
  });
});

const ALL_REPORTS = [
  "profit-loss",
  "tax-summary",
  "tax-payments",
  "trial-balance",
  "account-balances",
  "general-ledger",
  "balance-sheet",
  "journal-entry",
  "manual-journal-entry",
  "expense-report",
  "revenue-by-client",
  "invoice-details",
  "payments-collected",
  "accounts-aging",
  "accounts-payable-aging",
  "item-sales",
  "cash-flow",
  "credit-balance",
  "online-payments",
  "time-entry-details",
  "time-entry",
  "project-profitability",
  "profitability-summary",
  "profitability-details",
  "team-utilization",
  "retainer-summary",
  "recurring-revenue",
  "recurring-revenue-details",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "audit-log",
];

describe("every report", () => {
  it.each(ALL_REPORTS)("%s runs on real data without NaN or undefined cells", (type) => {
    const { db } = books();
    for (const method of ["accrual", "cash"]) {
      const report = runReport(db, type, { ...YEAR, method });
      expect(report.type).toBe(type);
      expect(report.companyName).toBe("Acme Inc.");
      expect(report.currency).toBe("USD");
      expect(Array.isArray(report.rows)).toBe(true);
      for (const r of report.rows) {
        for (const c of r.cells) {
          expect(c, `${type} ${r.label}`).not.toBeUndefined();
          if (typeof c === "number") expect(Number.isFinite(c), `${type} ${r.label}`).toBe(true);
          if (typeof c === "string")
            expect(c, `${type} ${r.label}`).not.toMatch(/NaN|undefined|Infinity/);
        }
      }
      for (const s of report.summaryCards ?? []) {
        if (typeof s.value === "number")
          expect(Number.isFinite(s.value), `${type} ${s.label}`).toBe(true);
      }
    }
  });

  it.each(["previous-period", "previous-year"])(
    "profit and loss compared with the %s has a finite number in every money cell",
    (compare) => {
      const { db } = books();
      for (const method of ["accrual", "cash"]) {
        const report = runReport(db, "profit-loss", { ...YEAR, method, compare });
        expect(report.columns).toHaveLength(5);
        for (const r of report.rows) {
          expect(r.cells, r.label).toHaveLength(4);
          for (const c of r.cells) {
            if (typeof c === "number") expect(Number.isFinite(c), r.label).toBe(true);
            else expect(c, r.label).not.toMatch(/NaN|undefined|Infinity/);
          }
        }
      }
    },
  );

  it("an unknown report type returns an empty report instead of throwing", () => {
    const { db } = books();
    const r = runReport(db, "made-up-report", YEAR);
    expect(r.rows).toEqual([]);
    expect(r.title).toBe("Made Up Report");
  });
});
