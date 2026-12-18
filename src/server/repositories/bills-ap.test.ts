/**
 * Bills, bill payments and Accounts Payable against the ledger.
 *
 * The first tests in each block are regression tests contributed by ApicVir with issues #158, #159
 * and #160 (the bill parts): standalone reproductions folded into this file, kept as written.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  bankReconciliationItems,
  bankReconciliations,
  bankTransactionMatches,
} from "../../db/schema";
import { importDomainRecord } from "../../importers";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { runReport } from "./reports";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => {
  app.close();
});

function report(kind: string, end = "2026-11-30", method: "accrual" | "cash" = "accrual") {
  return runReport(app.db, kind, {
    method,
    currency: "CAD",
    start: "2026-11-01",
    end,
    asOf: end,
  });
}
// Trial balance, debit positive.
function balance(account: string, end = "2026-11-30") {
  return report("trial-balance", end)
    .rows.filter((r) => r.label.startsWith(account + " ("))
    .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
}

function card(kind: string, label: string, method: "accrual" | "cash" = "accrual") {
  const value = report(kind, "2026-11-30", method).summaryCards?.find(
    (c) => c.label === label,
  )?.value;
  if (value === undefined) throw Error("No card for " + label);
  return Number(value);
}

async function bill(amount: number, date = "2026-11-08", tax = 0, extra: object = {}) {
  const vendor = await api("POST", "resources/billVendors", {
    name: "Example Supplier",
    currencyCode: "CAD",
  });
  return api("POST", "resources/bills", {
    vendorSourceId: vendor.sourceId,
    title: "Example Supplier",
    bill_number: "B-1",
    category: "Supplies",
    issue_date: date,
    due_date: date,
    currencyCode: "CAD",
    currency: "CAD",
    status: "unpaid",
    subtotal: (amount - tax).toFixed(2),
    tax: tax.toFixed(2),
    amount: amount.toFixed(2),
    ...extra,
  });
}
function pay(b: { sourceId: string; vendorSourceId: string }, amount: number, date: string) {
  return api("POST", "resources/billPayments", {
    billSourceId: b.sourceId,
    vendorSourceId: b.vendorSourceId,
    date,
    amount: amount.toFixed(2),
    currencyCode: "CAD",
    type: "Bank Transfer",
  });
}

function aging(end = "2026-11-30") {
  const row = report("accounts-payable-aging", end).rows.find(
    (r) => r.label === "Total Accounts Payable (CAD)",
  );
  return Number(row?.cells[5]);
}

describe("Accounts Payable Aging as of a date (#158)", () => {
  it("keeps the November balance after the final payment in December", async () => {
    const b = await bill(120);
    await pay(b, 20, "2026-11-18");
    expect(aging()).toBe(100);
    await pay(b, 100, "2026-12-03");
    expect(aging("2026-12-15")).toBe(0);
    expect(balance("Accounts Payable")).toBe(-100);
    expect(aging()).toBe(100);
  });

  it("excludes the December bill from November", async () => {
    await bill(80, "2026-12-03");
    expect(aging("2026-12-15")).toBe(80);
    expect(balance("Accounts Payable")).toBe(0);
    expect(aging()).toBe(0);
  });

  it("agrees with Accounts Payable on the trial balance at every date", async () => {
    const b = await bill(300, "2026-11-02");
    await pay(b, 50, "2026-11-10");
    await bill(40, "2026-11-20");
    await pay(b, 100, "2026-12-01");
    for (const end of ["2026-11-01", "2026-11-09", "2026-11-15", "2026-11-30", "2026-12-31"])
      expect(aging(end) + balance("Accounts Payable", end)).toBe(0);
  });
});

describe("deleting bills and bill payments (#159)", () => {
  it("reopens the bill after deleting the only payment", async () => {
    const b = await bill(80);
    const p = await pay(b, 80, "2026-11-25");
    await api("DELETE", "resources/billPayments/" + p.sourceId);
    const saved = await api("GET", "resources/bills/" + b.sourceId);
    const aging = report("accounts-payable-aging").rows.find(
      (r) => r.label === "Total Accounts Payable (CAD)",
    );
    expect(balance("Accounts Payable")).toBe(-80);
    expect({
      status: saved.status,
      paid: Number(saved.paidAmount),
      due: Number(saved.outstandingAmount),
      aged: Number(aging?.cells[5]),
    }).toEqual({ status: "unpaid", paid: 0, due: 80, aged: 80 });
  });

  it("rejects deletion of a paid bill or removes its payment too", async () => {
    const b = await bill(80);
    await pay(b, 80, "2026-11-25");
    expect(balance("Accounts Payable")).toBe(0);
    expect(balance("Cash")).toBe(-80);
    const { status } = await app.request("DELETE", "/api/resources/bills/" + b.sourceId);
    expect([200, 204, 400, 409, 422]).toContain(status);
    const kept = status >= 400;
    expect({
      ap: balance("Accounts Payable"),
      cash: balance("Cash"),
      expense: card("profit-loss", "Total Expenses"),
    }).toEqual({ ap: 0, cash: kept ? -80 : 0, expense: kept ? 80 : 0 });
  });

  it("deleting a paid bill deletes its payments (as FreshBooks does)", async () => {
    const b = await bill(80);
    const p = await pay(b, 30, "2026-11-25");
    expect((await app.request("DELETE", "/api/resources/bills/" + b.sourceId)).status).toBe(200);
    const payment = await api("GET", "resources/billPayments/" + p.sourceId);
    expect(payment.visibilityState).toBe(1);
    expect({ ap: balance("Accounts Payable"), cash: balance("Cash") }).toEqual({ ap: 0, cash: 0 });
  });

  it("keeps a partly paid bill partial when one of two payments is deleted", async () => {
    const b = await bill(100);
    await pay(b, 40, "2026-11-20");
    const p2 = await pay(b, 60, "2026-11-21");
    expect((await api("GET", "resources/bills/" + b.sourceId)).status).toBe("paid");
    await api("DELETE", "resources/billPayments/" + p2.sourceId);
    const saved = await api("GET", "resources/bills/" + b.sourceId);
    expect([saved.status, saved.paidAmount, saved.outstandingAmount]).toEqual([
      "partial",
      "40.00",
      "60.00",
    ]);
  });

  it("refuses to delete a bill whose payment is in the locked period, and keeps both", async () => {
    const b = await bill(80, "2026-12-01");
    await pay(b, 80, "2026-11-25");
    await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
    const res = await app.request("DELETE", "/api/resources/bills/" + b.sourceId);
    expect(res.status).toBe(409);
    expect((await api("GET", "resources/bills/" + b.sourceId)).visibilityState).not.toBe(1);
    expect(balance("Cash", "2026-12-31")).toBe(-80);
  });

  it("refuses to delete a bill whose payment is in a completed bank reconciliation", async () => {
    const b = await bill(80);
    const p = await pay(b, 80, "2026-11-25");
    const now = "2026-12-01T00:00:00.000Z";
    app.db
      .insert(bankTransactionMatches)
      .values({
        bankTransactionSourceId: "tx-1",
        matchType: "bill_payment",
        matchSourceId: p.sourceId,
        createdAt: now,
      })
      .run();
    app.db
      .insert(bankReconciliations)
      .values({
        sourceId: "rec-1",
        bankConnectionSourceId: "bank-1",
        statementEndDate: "2026-11-30",
        openingBalanceMinor: 0,
        endingBalanceMinor: -8000,
        currencyCode: "CAD",
        status: "completed",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    app.db
      .insert(bankReconciliationItems)
      .values({
        reconciliationSourceId: "rec-1",
        bankTransactionSourceId: "tx-1",
        amountMinor: -8000,
      })
      .run();
    const res = await app.request("DELETE", "/api/resources/bills/" + b.sourceId);
    expect(res.status).toBe(409);
    expect(balance("Accounts Payable")).toBe(0);
    expect(balance("Cash")).toBe(-80);
  });

  // Proposed duplicate protection. Allow a conflict response or a repeat that returns the same bill.
  it("avoids a second payable on an identical retry", async () => {
    const vendor = await api("POST", "resources/billVendors", {
      name: "Example Supplier",
      currencyCode: "CAD",
    });
    const data = {
      vendorSourceId: vendor.sourceId,
      bill_number: "B-1",
      issue_date: "2026-11-08",
      due_date: "2026-11-28",
      currencyCode: "CAD",
      subtotal: "80.00",
      tax: "0.00",
      amount: "80.00",
      status: "unpaid",
    };
    await api("POST", "resources/bills", data);
    expect(balance("Accounts Payable")).toBe(-80);
    const { status } = await app.request("POST", "/api/resources/bills", data);
    expect([200, 201, 400, 409, 422]).toContain(status);
    expect(balance("Accounts Payable")).toBe(-80);
  });

  it("a duplicate answers 409 with the original's id, and saves with force: true", async () => {
    const first = await bill(80);
    const data = {
      vendorSourceId: first.vendorSourceId,
      bill_number: "B-1",
      issue_date: "2026-11-08",
      amount: "80.00",
    };
    const dup = await app.request("POST", "/api/resources/bills", data);
    expect(dup.status).toBe(409);
    expect(dup.json).toMatchObject({ code: "duplicate_bill", existingSourceId: first.sourceId });
    // A different amount or date is a different bill.
    expect(
      (await app.request("POST", "/api/resources/bills", { ...data, amount: "81.00" })).status,
    ).toBe(201);
    expect(
      (await app.request("POST", "/api/resources/bills", { ...data, force: true })).status,
    ).toBe(201);
    expect(balance("Accounts Payable")).toBe(-241);
  });
});

describe("tax on bills (#160)", () => {
  beforeEach(async () => {
    await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  });

  function purchase() {
    return {
      cost: card("profit-loss", "Total Expenses"),
      taxDebit: balance("Sales Taxes Payable"),
      taxReported: card("tax-summary", "Taxes Paid (Expenses)"),
    };
  }
  const split = { cost: 100, taxDebit: 5, taxReported: 5 };

  it("control: a paid expense keeps its recoverable tax", async () => {
    await api("POST", "resources/expenses", {
      vendor: "Example Supplier",
      currencyCode: "CAD",
      date: "2026-11-10",
      amount: 105,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "5.00",
      taxInclusive: true,
    });
    expect(purchase()).toEqual(split);
  });

  it("preserves recoverable GST on a new bill before and after payment", async () => {
    const b = await bill(105, "2026-11-08", 5);
    expect(balance("Accounts Payable")).toBe(-105);
    const before = purchase();
    await pay(b, 105, "2026-11-24");
    expect(balance("Accounts Payable")).toBe(0);
    expect({ before, after: purchase() }).toEqual({ before: split, after: split });
  });

  it("adds a non-recoverable tax to the bill's cost (#162)", async () => {
    const taxes = (await api("GET", "resources/taxes")) as Array<{ sourceId: string }>;
    await api("PUT", `resources/taxes/${taxes[0]!.sourceId}`, { recoverable: false });
    const b = await bill(105, "2026-11-08", 5);
    await pay(b, 105, "2026-11-24");
    expect({ ...purchase(), cashCost: card("profit-loss", "Total Expenses", "cash") }).toEqual({
      cost: 105,
      taxDebit: 0,
      taxReported: 0,
      cashCost: 105,
    });
  });

  it("counts a bill's tax in the share paid in the period on the cash basis", async () => {
    const b = await bill(210, "2026-11-08", 10);
    await pay(b, 105, "2026-11-24");
    expect(card("tax-summary", "Taxes Paid (Expenses)", "cash")).toBe(5);
    expect(card("tax-summary", "Taxes Paid (Expenses)")).toBe(10);
  });

  it("keeps the tax name and rate on the bill", async () => {
    const b = await bill(105, "2026-11-08", 5);
    const line = b.rawJson.lines[0];
    expect([
      line.amount.amount,
      line.tax_name1,
      line.tax_percent1,
      line.tax_amount1.amount,
    ]).toEqual(["100.00", "GST", "5", "5.00"]);
  });

  it("asks which tax it is when the amount matches more than one", async () => {
    await api("POST", "resources/taxes", { name: "HST", amount: "5" });
    const res = await app.request("POST", "/api/resources/bills", {
      bill_number: "B-2",
      subtotal: "100.00",
      tax: "5.00",
      amount: "105.00",
    });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ code: "bill_tax_required", taxes: ["GST", "HST"] });
    const ok = await api("POST", "resources/bills", {
      bill_number: "B-2",
      subtotal: "100.00",
      tax: "5.00",
      amount: "105.00",
      taxName: "HST",
    });
    expect(ok.rawJson.lines[0].tax_name1).toBe("HST");
  });

  it("refuses a subtotal and tax that don't add up to the amount", async () => {
    const res = await app.request("POST", "/api/resources/bills", {
      subtotal: "100.00",
      tax: "5.00",
      amount: "110.00",
    });
    expect(res.status).toBe(400);
  });

  it("cash basis counts only the cost of a bill payment as an expense", async () => {
    const b = await bill(105, "2026-11-08", 5);
    await pay(b, 42, "2026-11-24");
    expect(card("profit-loss", "Total Expenses", "cash")).toBe(40);
    expect(card("tax-summary", "Taxes Paid (Expenses)", "cash")).toBe(2);
  });

  it("an imported FreshBooks bill keeps its tax lines", () => {
    const money = (amount: string) => ({ amount, code: "CAD" });
    importDomainRecord(
      {
        sqlite: app.sqlite,
        importedAt: "2026-12-01T00:00:00.000Z",
        identity: {
          userSourceId: "1",
          businessSourceId: "1",
          accountSourceId: "1",
          baseCurrency: "CAD",
          timezone: "America/Vancouver",
        },
      },
      "bills",
      {
        id: 9,
        bill_number: "IMP-1",
        issue_date: "2026-11-05",
        due_date: "2026-12-05",
        status: "unpaid",
        currency_code: "CAD",
        vis_state: 0,
        amount: money("200.00"),
        tax_amount: money("10.00"),
        total_amount: money("210.00"),
        paid: money("0.00"),
        outstanding: money("210.00"),
        lines: [
          {
            description: "Example",
            amount: money("200.00"),
            tax_name1: "GST",
            tax_percent1: "5",
            tax_amount1: money("10.00"),
          },
        ],
      },
    );
    expect(balance("Accounts Payable")).toBe(-210);
    expect(balance("Sales Taxes Payable")).toBe(10);
    expect(card("profit-loss", "Total Expenses")).toBe(200);
    expect(card("tax-summary", "Taxes Paid (Expenses)")).toBe(10);
  });

  it("reconciles profit and GST after a sale, a credit, a bill and a paid expense", async () => {
    const line = (unitCost: number) => ({
      name: "Example",
      qty: 1,
      unitCost,
      taxName1: "GST",
      taxPercent1: 5,
    });
    await api("PUT", "settings/finance", { fiscalYearEnd: "November 30" });
    const client = await api("POST", "resources/clients", {
      organization: "Example Customer",
      currencyCode: "CAD",
    });
    const common = { clientSourceId: client.sourceId, currencyCode: "CAD" };
    const inv = await api("POST", "resources/invoices", {
      ...common,
      createDate: "2026-11-06",
      dueDate: "2026-11-26",
      status: "sent",
      lines: [line(1000)],
    });
    await api("POST", "resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: 600,
      date: "2026-11-12",
      type: "Bank Transfer",
    });
    await api("POST", "resources/creditNotes", {
      ...common,
      date: "2026-11-18",
      lines: [line(200)],
      description: "Price reduction",
    });
    const b = await bill(420, "2026-11-08", 20);
    await pay(b, 120, "2026-11-25");
    await api("POST", "resources/expenses", {
      vendor: "Example Merchant",
      currencyCode: "CAD",
      date: "2026-11-10",
      amount: 105,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "5.00",
      taxInclusive: true,
    });
    await pay(b, 300, "2026-12-04");
    expect(balance("Cash")).toBe(375);
    expect(balance("Accounts Payable")).toBe(-300);
    // Profit = 1000 - 200 - 400 - 100. GST = 50 - 10 - 20 - 5: the credit note reduces the tax
    // owed, and the Sales Tax Summary agrees with Sales Taxes Payable on the ledger (#160).
    expect({
      profit: card("profit-loss", "Net Profit (CAD)"),
      liability: -balance("Sales Taxes Payable"),
      taxPaid: card("tax-summary", "Taxes Paid (Expenses)"),
      netTaxOwing: card("tax-summary", "Net Tax Owing"),
    }).toEqual({ profit: 300, liability: 15, taxPaid: 25, netTaxOwing: 15 });
  });
});
