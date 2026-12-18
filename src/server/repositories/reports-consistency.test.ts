/**
 * The reports must agree with each other and with the ledger: P&L net profit equals Current Year
 * Earnings on the balance sheet, aging as of a date equals Accounts Receivable for that date, and
 * credit applications are never counted as cash. (These started as known-bug tests.)
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import { ensureDefaultChartOfAccounts } from "./chart-of-accounts";
import { monthlyProfitLoss, runReport, summarizeUnbilledTime } from "./reports";
import type { Report } from "./reports";
import { createTypedResource, deleteTypedResource, executeResourceAction } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const any = (v: unknown) => v as Record<string, any>;

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const db = t.db;
  const client = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  // One 100.00 invoice, no tax, issued and due in 2024.
  const inv = any(
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2024-03-01",
      dueDate: "2024-03-31",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    }),
  );
  return { db, client, inv };
}

const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);
const cyeOf = (r: Report) =>
  Number(r.rows.find((x) => x.label === "Current Year Earnings")?.cells[0]);

describe("profit and loss vs the ledger", () => {
  // Was a bug: the P&L never reads other_incomes, but the ledger books them as income (ledger.ts
  // "Other income: Dr Cash / Cr Other Income"). Net profit on the P&L is lower than Current Year Earnings
  // on the balance sheet by the other income. (reports.ts `case "profit-loss"`, ~line 557.)
  it("includes other income", () => {
    const { db } = setup();
    createTypedResource(db, "otherIncomes", {
      amount: 25,
      date: "2024-05-01",
      sourceName: "Workshop",
    });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Net Profit (USD)")).toBe(125);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(125);
  });

  // Was a bug: bills are expenses in the ledger (ledger.ts "Bills: Dr Expense / Cr AP") but the P&L
  // never reads the bills table, so net profit is overstated by every bill.
  it("includes bills as expenses", () => {
    const { db } = setup();
    createTypedResource(db, "bills", { amount: 30, issueDate: "2024-05-01" });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Net Profit (USD)")).toBe(70);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(70);
  });

  // Was a bug: credit notes reduce sales in the ledger (ledger.ts "Credit notes: Dr Sales") but the
  // accrual P&L ignores them, so income is overstated by every credit note issued.
  it("subtracts credit notes from accrual income", () => {
    const { db, client } = setup();
    createTypedResource(db, "creditNotes", {
      clientSourceId: client.sourceId,
      amount: 10,
      date: "2024-06-01",
    });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Total Income")).toBe(90);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(90);
  });
});

describe("credit applications are not cash", () => {
  // Was a bug: applying a credit note to an invoice creates a payment with fromCredit = true. The cash
  // P&L (`case "profit-loss"`, periodPayments) and Payments Collected (`case "payments-collected"`) do not
  // skip those, so a goodwill credit shows up as cash collected / cash income. The ledger already treats it
  // correctly (Dr Client Credits, not Cash).
  it("cash P&L and payments collected leave out credit-note applications", async () => {
    const { db, client, inv } = setup();
    createTypedResource(db, "creditNotes", {
      clientSourceId: client.sourceId,
      amount: 40,
      date: "2024-03-02",
    });
    const applied = any(
      await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {}),
    );
    expect(applied.ok).toBe(true);
    db.update(schema.payments).set({ date: "2024-03-02" }).run();

    expect(card(runReport(db, "payments-collected", YEAR), "Total Collected")).toBe(0);
    expect(card(runReport(db, "profit-loss", { ...YEAR, method: "cash" }), "Total Income")).toBe(0);
  });
});

describe("sales tax summary", () => {
  // Was a bug (tax filing): "Taxable Invoiced" adds up line.amount, which is the line subtotal BEFORE the
  // invoice discount (reports.ts `case "tax-summary"`, ~line 945). Tax is (correctly) charged on the
  // discounted amount, so the taxable sales a business would report are overstated.
  it("reports taxable sales after the invoice discount", () => {
    const { db } = setup();
    // 200 with a 10% discount: taxable 180, VAT 18.
    createTypedResource(db, "invoices", {
      status: "sent",
      createDate: "2024-04-01",
      discountValue: 10,
      lines: [{ name: "A", qty: 2, unitCost: 100, taxName1: "VAT", taxPercent1: 10 }],
    });
    const vat = runReport(db, "tax-summary", YEAR).rows.find((r) => r.label === "VAT");
    expect(vat?.cells[2]).toBe(18);
    expect(vat?.cells[1]).toBe(180);
  });
});

describe("accounts aging as of a past date", () => {
  // Was a bug: accounts aging is an "as of" report but uses each invoice's CURRENT outstanding balance
  // (reports.ts `case "accounts-aging"`, ~line 1884). Payments received after the as-of date make an invoice
  // disappear from (or shrink in) a past aging report, so it no longer matches Accounts Receivable on the
  // balance sheet for the same date.
  it("ignores payments received after the as-of date", () => {
    const { db, inv } = setup();
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      amount: 100,
      date: "2024-08-01",
    });
    const asOf = "2024-06-30";
    const aging = runReport(db, "accounts-aging", { asOf });
    const ar = runReport(db, "balance-sheet", { asOf }).rows.find((r) =>
      /^Accounts Receivable/.test(r.label),
    );
    expect(Number(ar?.cells[0])).toBe(100);
    expect(card(aging, "Total Outstanding")).toBe(100);
  });
});

describe("manual journal entries", () => {
  function withChart() {
    const ctx = setup();
    ensureDefaultChartOfAccounts(ctx.db, "USD");
    return ctx;
  }
  const je = (
    db: ReturnType<typeof setup>["db"],
    date: string,
    debit: string,
    credit: string,
    amount: number,
  ) =>
    any(
      createTypedResource(db, "manualJournalEntries", {
        name: "Adjustment",
        userEnteredDate: date,
        lines: [
          { accountSourceId: debit, debit: amount },
          { accountSourceId: credit, credit: amount },
        ],
      }),
    );
  const glLines = (db: ReturnType<typeof setup>["db"]) =>
    card(runReport(db, "general-ledger", YEAR), "Journal Lines");

  it("an entry to an expense account reaches the P&L, and net profit still equals current year earnings", () => {
    const { db } = withChart();
    // Depreciation: Dr Operating Expenses 30 / Cr Equipment 30.
    je(db, "2024-06-30", "default-6000", "default-1500", 30);
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Total Expenses")).toBe(30);
    expect(card(pl, "Net Profit (USD)")).toBe(70);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(70);
    expect(pl.rows.find((r) => r.label === "Operating Expenses")?.cells.at(-1)).toBe(30);
  });

  it("an entry to an income account reaches the P&L and the cash flow", () => {
    const { db } = withChart();
    // Dr Cash 40 / Cr Other Income 40.
    je(db, "2024-07-01", "default-1000", "default-4900", 40);
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Total Income")).toBe(140);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(140);
    const cf = runReport(db, "cash-flow", YEAR);
    expect(card(cf, "Total Cash In")).toBe(40);
  });

  it("deleting an entry removes its lines from every report", () => {
    const { db } = withChart();
    const before = glLines(db);
    const entry = je(db, "2024-06-30", "default-6000", "default-1500", 30);
    expect(glLines(db)).toBe(before + 2);

    deleteTypedResource(db, "manualJournalEntries", entry.sourceId);
    expect(glLines(db)).toBe(before);
    expect(card(runReport(db, "profit-loss", YEAR), "Net Profit (USD)")).toBe(100);
    const bs = runReport(db, "balance-sheet", { asOf: "2024-12-31" });
    expect(bs.rows.some((r) => /^Equipment/.test(r.label))).toBe(false);
    expect(cyeOf(bs)).toBe(100);
    const tb = runReport(db, "trial-balance", { asOf: "2024-12-31" });
    expect(tb.rows.some((r) => /^Equipment/.test(r.label))).toBe(false);
    const manual = runReport(db, "manual-journal-entry", YEAR);
    expect(manual.rows.filter((r) => r.kind !== "total")).toEqual([]);
  });

  it("lines left behind by an older delete (header only) are ignored", () => {
    const { db } = withChart();
    const entry = je(db, "2024-06-30", "default-6000", "default-1500", 30);
    db.update(schema.manualJournalEntries).set({ visibilityState: 1 }).run();
    expect(entry.sourceId).toBeTruthy();
    expect(card(runReport(db, "profit-loss", YEAR), "Net Profit (USD)")).toBe(100);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(100);
  });
});

describe("cash flow", () => {
  it("starts from the opening cash balance and ends at the balance sheet's cash", () => {
    const { db, inv } = setup();
    ensureDefaultChartOfAccounts(db, "USD");
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      amount: 60,
      date: "2024-03-10",
    });
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      amount: 40,
      date: "2024-08-10",
    });
    // Owner puts 500 in: Dr Cash / Cr Owner's Equity.
    createTypedResource(db, "manualJournalEntries", {
      userEnteredDate: "2024-05-01",
      lines: [
        { accountSourceId: "default-1000", debit: 500 },
        { accountSourceId: "default-3000", credit: 500 },
      ],
    });
    const cf = runReport(db, "cash-flow", { start: "2024-04-01", end: "2024-12-31" });
    expect(card(cf, "Opening Cash")).toBe(60);
    expect(card(cf, "Total Cash In")).toBe(540);
    expect(card(cf, "Closing Cash")).toBe(600);
    const cash = runReport(db, "balance-sheet", { asOf: "2024-12-31" }).rows.find((r) =>
      /^Cash/.test(r.label),
    );
    expect(cash?.cells[0]).toBe(600);
  });
});

describe("discounts", () => {
  it("item sales use the discounted line amounts, so they match P&L income", () => {
    const { db } = setup();
    // 1000 at 8.5% with a 10% discount: taxable 900, tax 76.50.
    createTypedResource(db, "invoices", {
      status: "sent",
      createDate: "2024-04-01",
      discountValue: 10,
      lines: [{ name: "Consulting", qty: 1, unitCost: 1000, taxName1: "GST", taxPercent1: 8.5 }],
    });
    const items = runReport(db, "item-sales", YEAR);
    expect(items.rows.find((r) => r.label === "Consulting")?.cells[3]).toBe(900);
    expect(card(items, "Total Revenue")).toBe(
      card(runReport(db, "profit-loss", YEAR), "Total Income"),
    );
  });
});

describe("accounts aging as of a date", () => {
  it("adds back only the payments received after the date", () => {
    const { db, inv } = setup();
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      amount: 30,
      date: "2024-04-15",
    });
    createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      amount: 70,
      date: "2024-09-01",
    });
    for (const [asOf, expected] of [
      ["2024-02-01", 0], // not issued yet
      ["2024-04-01", 100],
      ["2024-06-30", 70],
      ["2024-12-31", 0],
    ] as const) {
      const aging = runReport(db, "accounts-aging", { asOf });
      const ar = runReport(db, "balance-sheet", { asOf }).rows.find((r) =>
        /^Accounts Receivable/.test(r.label),
      );
      expect(card(aging, "Total Outstanding"), asOf).toBe(expected);
      expect(Number(ar?.cells[0] ?? 0), asOf).toBe(expected);
    }
  });
});

describe("report periods", () => {
  it("point-in-time reports default to today, not the end of the fiscal year", () => {
    const { db } = setup();
    const today = businessToday(loadReportBusinessInfo(db));
    expect(runReport(db, "balance-sheet").period.end).toBe(today);
    expect(runReport(db, "accounts-aging").period.end).toBe(today);
  });

  it("labels the All Time range instead of showing years 1900 and 9999", () => {
    const { db } = setup();
    expect(
      runReport(db, "profit-loss", { start: "1900-01-01", end: "9999-12-31" }).dateRangeLabel,
    ).toBe("All Time");
  });
});

describe("dashboard figures come from the reports", () => {
  it("monthly P&L matches the Profit and Loss report", () => {
    const { db } = setup();
    createTypedResource(db, "otherIncomes", {
      amount: 25,
      date: "2024-05-01",
      sourceName: "Workshop",
    });
    createTypedResource(db, "bills", { amount: 30, issueDate: "2024-05-01" });
    const months = monthlyProfitLoss(db, 2024, "USD");
    expect(months).toHaveLength(12);
    expect(months[2].incomeBilled).toBe(100);
    expect(months[4]).toMatchObject({
      incomeBilled: 25,
      expenses: 30,
      netProfit: -5,
      cashCollected: 25,
      cashExpenses: 0,
    });
    const total = months.reduce((s, m) => s + m.netProfit, 0);
    expect(total).toBe(card(runReport(db, "profit-loss", YEAR), "Net Profit (USD)"));
  });

  it("unbilled time uses the same rate rule as invoicing (the project's billing method, then fallbacks)", () => {
    const { db } = setup();
    db.update(schema.businessSettings)
      .set({ rawJson: { defaultHourlyRate: 50 } })
      .run();
    const service = any(createTypedResource(db, "services", { name: "Design", rate: 200 }));
    const project = any(
      createTypedResource(db, "projects", {
        title: "Website",
        rate: 130,
        billingMethod: "service_rate",
      }),
    );
    const base = { startedAt: "2024-04-01T09:00:00Z", duration: 3600, billable: true };
    createTypedResource(db, "timeEntries", {
      ...base,
      projectSourceId: project.sourceId,
      serviceSourceId: service.sourceId,
    }); // 200
    createTypedResource(db, "timeEntries", { ...base, projectSourceId: project.sourceId }); // 130
    createTypedResource(db, "timeEntries", { ...base }); // default 50
    const unbilled = summarizeUnbilledTime(db, { year: 2024 });
    expect(unbilled).toMatchObject({
      entriesCount: 3,
      totalSeconds: 10800,
      billableAmount: 380,
      unratedSeconds: 0,
    });
    expect(card(runReport(db, "time-entry-details", YEAR), "Billable Value")).toBe(380);
  });
});
