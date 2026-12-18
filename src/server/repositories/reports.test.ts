import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WORKER_SCHEMA_DDL } from "../../db/d1-adapter";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import type { DatabaseClient } from "../../db/client";
import { runReport } from "./reports";
import type { Report } from "./reports";
import {
  createTypedResource,
  getResource,
  inTransaction,
  summarizeDashboard,
  updateTypedResource,
} from "./resources";
import { todayISO } from "../../shared/business";

let sqlite: Database.Database | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function freshDb(): DatabaseClient {
  sqlite = new Database(":memory:");
  sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(sqlite);
  return drizzle(sqlite, { schema }) as unknown as DatabaseClient;
}

function cell(report: Report, label: string, idx = 0): number {
  const row = report.rows.find((r) => r.label === label);
  if (!row)
    throw new Error(`row ${label} not found in ${report.rows.map((r) => r.label).join(", ")}`);
  return Number(row.cells[idx]);
}

function seed(db: DatabaseClient) {
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "EUR", rawJson: {} })
    .run();
  // Prior-year invoice, paid in the prior year.
  db.insert(schema.invoices)
    .values({
      sourceId: "i1",
      invoiceNumber: "0001",
      status: "sent",
      currencyCode: "EUR",
      amount: "110.00",
      outstanding: "0",
      paidAmount: "110.00",
      createDate: "2023-03-01",
      rawJson: {},
    } as never)
    .run();
  db.insert(schema.invoiceLines)
    .values({
      invoiceSourceId: "i1",
      sourceId: "l1",
      amount: "100.00",
      currencyCode: "EUR",
      taxName1: "VAT",
      taxAmount1: "10.00",
      rawJson: {},
    } as never)
    .run();
  db.insert(schema.payments)
    .values({
      sourceId: "p1",
      invoiceSourceId: "i1",
      currencyCode: "EUR",
      amount: "110.00",
      date: "2023-03-10",
      rawJson: {},
    } as never)
    .run();
  // Current-year invoice, unpaid, and an expense with tax.
  db.insert(schema.invoices)
    .values({
      sourceId: "i2",
      invoiceNumber: "0002",
      status: "sent",
      currencyCode: "EUR",
      amount: "200.00",
      outstanding: "200.00",
      paidAmount: "0",
      createDate: "2024-02-01",
      rawJson: {},
    } as never)
    .run();
  db.insert(schema.expenses)
    .values({
      sourceId: "e1",
      vendor: "Paper Co",
      currencyCode: "EUR",
      amount: "55.00",
      date: "2024-02-05",
      rawJson: {},
    } as never)
    .run();
  db.insert(schema.expenseTaxes)
    .values({ expenseSourceId: "e1", slot: 1, taxName: "VAT", taxAmount: "5.00" })
    .run();
}

describe("reports", () => {
  it("works on an empty database with neutral defaults", () => {
    const db = freshDb();
    const bs = runReport(db, "balance-sheet", {});
    expect(bs.companyName).toBe("");
    expect(bs.currency).toBe("USD");
    expect(bs.rows.some((r) => /Cash and Accounts Receivable/.test(r.label))).toBe(false);
    const pl = runReport(db, "profit-loss", {});
    expect(pl.rows.length).toBeGreaterThan(0);
  });

  it("uses the configured business name and currency", () => {
    const db = freshDb();
    seed(db);
    const r = runReport(db, "profit-loss", { start: "2024-01-01", end: "2024-12-31" });
    expect(r.companyName).toBe("Acme Inc.");
    expect(r.currency).toBe("EUR");
  });

  it("balance sheet is cumulative and Assets = Liabilities + Equity", () => {
    const db = freshDb();
    seed(db);
    const bs = runReport(db, "balance-sheet", { start: "2024-01-01", end: "2024-12-31" });
    const assets = cell(bs, "Total Assets");
    const liabilities = cell(bs, "Total Liabilities");
    const equity = cell(bs, "Total Equity");
    // Cash 110 (prior year) - 55 expense + AR 200 = 255
    expect(assets).toBeCloseTo(255, 2);
    expect(assets).toBeCloseTo(liabilities + equity, 2);
    // Prior-year income is closed into retained earnings.
    expect(bs.rows.some((r) => r.label.startsWith("Retained Earnings"))).toBe(true);
  });

  it("trial balance debits equal credits as of the period end", () => {
    const db = freshDb();
    seed(db);
    const tb = runReport(db, "trial-balance", { start: "2024-06-01", end: "2024-12-31" });
    const total = tb.rows[tb.rows.length - 1];
    expect(Number(total.cells[1])).toBeGreaterThan(0);
    expect(Number(total.cells[1])).toBeCloseTo(Number(total.cells[2]), 2);
  });
});

describe("chart of accounts and manual journal entries", () => {
  it("seeds a default chart on a fresh install and posts a balanced manual entry", async () => {
    const { listResources, createTypedResource } = await import("./resources");
    const db = freshDb();
    const accounts = listResources(db, "journalEntryAccounts", "") as Array<{
      sourceId: string;
      accountName: string;
    }>;
    expect(accounts.length).toBeGreaterThan(5);
    const cash = accounts.find((a) => a.accountName === "Cash")!;
    const equity = accounts.find((a) => a.accountName === "Owner's Equity")!;

    expect(() =>
      createTypedResource(db, "manualJournalEntries", {
        name: "Unbalanced",
        userEnteredDate: "2024-01-01",
        lines: [{ accountSourceId: cash.sourceId, debit: 10, credit: 0 }],
      }),
    ).toThrow();

    createTypedResource(db, "manualJournalEntries", {
      name: "Owner investment",
      userEnteredDate: "2024-01-02",
      lines: [
        { accountSourceId: cash.sourceId, debit: 500, credit: 0 },
        { accountSourceId: equity.sourceId, debit: 0, credit: 500 },
      ],
    });
    const bs = runReport(db, "balance-sheet", { start: "2024-01-01", end: "2024-12-31" });
    expect(cell(bs, "Total Assets")).toBeCloseTo(500, 2);
    expect(cell(bs, "Total Equity")).toBeCloseTo(500, 2);

    const balances = runReport(db, "account-balances", { start: "2024-12-31", end: "2024-12-31" });
    const cashRow = balances.rows.find((r) => r.cells[0] === cash.sourceId);
    expect(Number(cashRow?.cells[4])).toBeCloseTo(500, 2);
  });

  it("creates sub-accounts under a parent and rejects accounts without a number", async () => {
    const { listResources, createTypedResource } = await import("./resources");
    const db = freshDb();
    const accounts = listResources(db, "journalEntryAccounts", "") as Array<{
      sourceId: string;
      accountName: string;
    }>;
    const opex = accounts.find((a) => a.accountName === "Operating Expenses")!;
    createTypedResource(db, "journalEntrySubAccounts", {
      parentAccountSourceId: opex.sourceId,
      name: "Software",
    });
    const after = listResources(db, "journalEntryAccounts", "") as Array<{
      sourceId: string;
      subAccounts: Array<{ name: string }>;
    }>;
    expect(after.find((a) => a.sourceId === opex.sourceId)?.subAccounts.map((s) => s.name)).toEqual(
      ["Software"],
    );
    expect(() =>
      createTypedResource(db, "journalEntryAccounts", {
        accountName: "No number",
        accountType: "expense",
      }),
    ).toThrow();
  });

  it("annualizes recurring profiles by frequency and ignores inactive ones", () => {
    const db = freshDb();
    seed(db);
    db.insert(schema.recurringProfiles)
      .values([
        {
          sourceId: "r1",
          clientSourceId: null,
          frequency: "m",
          status: "active",
          amount: "100.00",
          currencyCode: "EUR",
          createDate: "2024-01-01",
          rawJson: {},
        },
        {
          sourceId: "r2",
          clientSourceId: null,
          frequency: "3m",
          status: "active",
          amount: "300.00",
          currencyCode: "EUR",
          createDate: "2024-01-01",
          rawJson: {},
        },
        {
          sourceId: "r3",
          clientSourceId: null,
          frequency: "m",
          status: "cancelled",
          amount: "999.00",
          currencyCode: "EUR",
          createDate: "2024-01-01",
          rawJson: {},
        },
      ] as never)
      .run();
    const r = runReport(db, "recurring-revenue-details", {
      start: "2024-01-01",
      end: "2024-12-31",
    });
    const total = r.rows.find((x) => x.kind === "total")!;
    expect(total.cells[5]).toBe(1200 + 1200);
  });

  it("attributes project revenue by billed time and respects the period", () => {
    const db = freshDb();
    seed(db);
    db.insert(schema.projects)
      .values({ sourceId: "pr1", title: "Website", rawJson: {} } as never)
      .run();
    db.insert(schema.timeEntries)
      .values({
        sourceId: "t1",
        projectSourceId: "pr1",
        invoiceSourceId: "i2",
        duration: 3600,
        billable: true,
        billed: true,
        startedAt: "2024-01-20T10:00:00Z",
        rawJson: {},
      } as never)
      .run();
    const r = runReport(db, "profitability-summary", { start: "2024-01-01", end: "2024-12-31" });
    expect(cell(r, "Website", 2)).toBe(200);
    const empty = runReport(db, "profitability-summary", {
      start: "2022-01-01",
      end: "2022-12-31",
    });
    expect(empty.rows.some((x) => x.label === "Website")).toBe(false);
  });

  it("dashboard summary and P&L report agree on income (net of tax) and expenses", () => {
    const db = freshDb();
    const y = todayISO("UTC").slice(0, 4);
    db.insert(schema.businessSettings)
      .values({ businessSourceId: "b1", baseCurrency: "EUR", rawJson: {} })
      .run();
    db.insert(schema.invoices)
      .values({
        sourceId: "i9",
        invoiceNumber: "9",
        status: "sent",
        currencyCode: "EUR",
        amount: "113.00",
        outstanding: "56.50",
        paidAmount: "56.50",
        createDate: `${y}-01-15`,
        rawJson: {},
      } as never)
      .run();
    db.insert(schema.invoiceLines)
      .values({
        invoiceSourceId: "i9",
        sourceId: "l9",
        amount: "100.00",
        currencyCode: "EUR",
        taxName1: "VAT",
        taxAmount1: "13.00",
        rawJson: {},
      } as never)
      .run();
    db.insert(schema.payments)
      .values({
        sourceId: "p9",
        invoiceSourceId: "i9",
        currencyCode: "EUR",
        amount: "56.50",
        date: `${y}-01-20`,
        rawJson: {},
      } as never)
      .run();
    db.insert(schema.expenses)
      .values({
        sourceId: "e9",
        currencyCode: "EUR",
        amount: "22.00",
        date: `${y}-01-05`,
        rawJson: {},
      } as never)
      .run();
    db.insert(schema.expenseTaxes)
      .values({ expenseSourceId: "e9", slot: 1, taxName: "VAT", taxAmount: "2.00" })
      .run();

    const period = { start: `${y}-01-01`, end: `${y}-12-31` };
    const accrual = runReport(db, "profit-loss", period);
    const cash = runReport(db, "profit-loss", { ...period, method: "cash" });
    const dash = summarizeDashboard(db) as unknown as {
      profitAndLoss: Record<
        string,
        Array<{ incomeBilled: number; cashCollected: number; expenses: number }>
      >;
    };
    const jan = dash.profitAndLoss[y][0];
    expect(cell(accrual, "Total Income", 12)).toBe(100);
    expect(jan.incomeBilled).toBe(100);
    expect(cell(cash, "Total Income", 12)).toBe(50);
    expect(jan.cashCollected).toBe(50);
    expect(cell(accrual, "Total Expenses", 12)).toBe(20);
    expect(jan.expenses).toBe(20);
    const tax = runReport(db, "tax-summary", { ...period, method: "cash" });
    expect(tax.rows.find((r) => r.kind === "total")?.cells[2]).toBe(6.5);
  });

  it("getResource returns nothing for unknown IDs and the API rejects unsupported writes", () => {
    const db = freshDb();
    seed(db);
    db.insert(schema.users)
      .values({ sourceId: "u1", email: "jane@example.com", rawJson: {} })
      .run();
    expect(getResource(db, "users", "nope")).toBeUndefined();
    expect(getResource(db, "businessSettings", "nope")).toBeUndefined();
    expect(getResource(db, "paymentOptions", "missing-invoice")).toBeUndefined();
    expect(() => createTypedResource(db, "webhookCallbacks", { name: "x" })).toThrow();
    db.insert(schema.clients)
      .values({ sourceId: "c1", organization: "Acme Inc.", rawJson: {} } as never)
      .run();
    const contact = createTypedResource(db, "clientContacts", {
      clientSourceId: "c1",
      firstName: "Jane",
      email: "jane@example.com",
    }) as { email: string };
    expect(contact.email).toBe("jane@example.com");
    db.insert(schema.services)
      .values({ sourceId: "s1", name: "Design", rawJson: {} } as never)
      .run();
    createTypedResource(db, "serviceRates", { serviceSourceId: "s1", rate: "50" });
    const updated = updateTypedResource(db, "serviceRates", "services:s1", { rate: "80" }) as {
      amount: string;
    };
    expect(updated.amount).toBe("80.00");
  });

  it("rolls back every statement of a failed write", () => {
    const db = freshDb();
    expect(() =>
      inTransaction(db, () => {
        db.insert(schema.clients)
          .values({ sourceId: "tx1", organization: "Acme Inc.", rawJson: {} } as never)
          .run();
        inTransaction(db, () => {
          db.insert(schema.clients)
            .values({ sourceId: "tx2", organization: "Acme Inc.", rawJson: {} } as never)
            .run();
        });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.select().from(schema.clients).all()).toHaveLength(0);
  });

  it("computes document totals in whole cents with the discount allocated across lines", () => {
    const db = freshDb();
    db.insert(schema.businessSettings)
      .values({ businessSourceId: "b1", baseCurrency: "EUR", rawJson: {} })
      .run();
    const inv = createTypedResource(db, "invoices", {
      discountValue: 10,
      lines: [
        { name: "A", qty: 3, unitCost: 0.1, taxName1: "VAT", taxRate1: 7 },
        { name: "B", qty: 1, unitCost: 0.35, taxName1: "VAT", taxRate1: 7 },
        { name: "C", qty: 1, unitCost: 19.99, taxName1: "VAT", taxRate1: 7 },
      ],
    }) as { amount: unknown };
    const row = db.select().from(schema.invoices).all()[0];
    // subtotal 20.64, discount 2.06, taxable 18.58 split per line, tax rounded per line
    const lines = db.select().from(schema.invoiceLines).all();
    const taxMinor = lines.reduce((s, l) => s + Math.round(Number(l.taxAmount1) * 100), 0);
    expect(Number(row.amount)).toBeCloseTo((2064 - 206 + taxMinor) / 100, 10);
    expect(inv).toBeTruthy();
  });

  it("enters expenses tax-inclusive by default and tax-exclusive on request", () => {
    const db = freshDb();
    db.insert(schema.businessSettings)
      .values({ businessSourceId: "b1", baseCurrency: "EUR", rawJson: {} })
      .run();
    createTypedResource(db, "expenses", {
      amount: "113.00",
      taxName1: "VAT",
      taxPercent1: "13",
      date: "2024-01-01",
    });
    createTypedResource(db, "expenses", {
      amount: "100.00",
      taxName1: "VAT",
      taxPercent1: "13",
      taxInclusive: false,
      date: "2024-01-02",
    });
    const rows = db
      .select()
      .from(schema.expenses)
      .all()
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
    expect(Number(rows[0].amount)).toBe(113);
    expect(Number(rows[1].amount)).toBe(113);
    const taxes = db.select().from(schema.expenseTaxes).all();
    expect(taxes.map((t) => Number(t.taxAmount))).toEqual([13, 13]);
  });

  it("ignores client-supplied IDs on create and rejects malformed input before writing", () => {
    const db = freshDb();
    db.insert(schema.businessSettings)
      .values({ businessSourceId: "b1", baseCurrency: "EUR", rawJson: {} })
      .run();
    const a = createTypedResource(db, "clients", {
      sourceId: "999",
      organization: "Acme Inc.",
    }) as { sourceId: string };
    expect(a.sourceId).toBe("1");
    expect(() =>
      createTypedResource(db, "invoices", {
        createDate: "not-a-date",
        lines: [{ name: "A", qty: 1, unitCost: 5 }],
      }),
    ).toThrow(/Invalid input/);
    expect(() =>
      createTypedResource(db, "invoices", { lines: [{ name: "A", qty: "lots", unitCost: 5 }] }),
    ).toThrow(/lines.0.qty/);
    expect(() =>
      createTypedResource(db, "expenses", { amount: "12", currencyCode: "dollars" }),
    ).toThrow(/currencyCode/);
    expect(db.select().from(schema.invoices).all()).toHaveLength(0);
    expect(db.select().from(schema.expenses).all()).toHaveLength(0);
  });

  it("pages and date-filters resource lists", async () => {
    const db = freshDb();
    const { listResources } = await import("./resources");
    db.insert(schema.businessSettings)
      .values({ businessSourceId: "b1", baseCurrency: "EUR", rawJson: {} })
      .run();
    for (let k = 1; k <= 5; k++) {
      db.insert(schema.expenses)
        .values({
          sourceId: `x${k}`,
          currencyCode: "EUR",
          amount: "1.00",
          date: `2024-0${k}-01`,
          rawJson: {},
        } as never)
        .run();
    }
    const all = listResources(db, "expenses") as unknown[];
    expect(all).toHaveLength(5);
    expect(
      listResources(db, "expenses", undefined, { limit: 2, offset: 1 }) as unknown[],
    ).toHaveLength(2);
    expect(
      listResources(db, "expenses", undefined, {
        from: "2024-02-01",
        to: "2024-03-31",
      }) as unknown[],
    ).toHaveLength(2);
  });

  it("labels point-in-time reports 'As of' and accepts an asOf date", () => {
    const db = freshDb();
    seed(db);
    const bs = runReport(db, "balance-sheet", { asOf: "2023-12-31" });
    expect(bs.period.end).toBe("2023-12-31");
    expect(bs.dateRangeLabel).toBe("As of Dec 31, 2023");
    const pl = runReport(db, "profit-loss", { start: "2024-01-01", end: "2024-12-31" });
    expect(pl.dateRangeLabel?.startsWith("For ")).toBe(true);
  });
});
