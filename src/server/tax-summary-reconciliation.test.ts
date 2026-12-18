// Regression tests for #160 (Sales Tax Summary vs the ledger), contributed by ApicVir in the issue.
// The bill cases depend on the bill tax split (#158/#159), which is a separate change: they are
// skipped here until it lands.
import { beforeEach, afterEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";
import { importDomainRecord } from "../importers";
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
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
});
afterEach(() => {
  app.close();
});

function report(kind: string, end = "2026-11-30") {
  return runReport(app.db, kind, {
    method: "accrual",
    currency: "CAD",
    start: "2026-11-01",
    end,
    asOf: end,
  });
}
// Trial balance, debit positive.
function balance(account: string) {
  return report("trial-balance")
    .rows.filter((r) => r.label.startsWith(account + " ("))
    .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
}

function card(kind: string, label: string) {
  const value = report(kind).summaryCards?.find((c) => c.label === label)?.value;
  if (value === undefined) throw Error("No card for " + label);
  return Number(value);
}

async function bill(amount: number, date = "2026-11-08", tax = 0) {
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

const line = (unitCost: number) => ({
  name: "Example",
  qty: 1,
  unitCost,
  taxName1: "GST",
  taxPercent1: 5,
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
it.skip("preserves recoverable GST on a new bill before and after payment", async () => {
  const b = await bill(105, "2026-11-08", 5);
  expect(balance("Accounts Payable")).toBe(-105);
  const before = purchase();
  await pay(b, 105, "2026-11-24");
  expect(balance("Accounts Payable")).toBe(0);
  expect({ before, after: purchase() }).toEqual({ before: split, after: split });
});
it("includes the issued taxable credit in Net Tax Owing", async () => {
  const client = await api("POST", "resources/clients", {
    organization: "Example Customer",
    currencyCode: "CAD",
  });
  const common = { clientSourceId: client.sourceId, currencyCode: "CAD" };
  await api("POST", "resources/invoices", {
    ...common,
    createDate: "2026-11-06",
    dueDate: "2026-11-26",
    status: "sent",
    lines: [line(100)],
  });
  await api("POST", "resources/creditNotes", {
    ...common,
    date: "2026-11-19",
    lines: [line(20)],
    description: "Price reduction",
  });
  expect(card("profit-loss", "Total Income")).toBe(80);
  expect(balance("Sales Taxes Payable")).toBe(-4);
  expect(card("tax-summary", "Net Tax Owing")).toBe(4);
});
it("uses the discounted base on an imported invoice", () => {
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
    "invoices",
    {
      id: 1,
      invoiceid: 1,
      invoice_number: "TEST01",
      create_date: "2026-11-01",
      due_date: "2026-11-30",
      vis_state: 0,
      status: 2,
      v3_status: "sent",
      currency_code: "CAD",
      discount_value: "10",
      discount_total: money("-10.00"),
      amount: money("94.50"),
      paid: money("0.00"),
      outstanding: money("94.50"),
      lines: [
        {
          lineid: 1,
          invoiceid: 1,
          qty: "1",
          name: "Example",
          unit_cost: money("100.00"),
          amount: money("100.00"),
          taxName1: "GST",
          taxAmount1: "5",
          taxAmount2: "0",
          compounded_tax: false,
        },
      ],
    },
  );
  expect(balance("Accounts Receivable")).toBe(94.5);
  expect({
    owing: card("tax-summary", "Net Tax Owing"),
    liability: -balance("Sales Taxes Payable"),
  }).toEqual({ owing: 4.5, liability: 4.5 });
});

it.skip("reconciles profit and GST after a sale, a credit, a bill and a paid expense", async () => {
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
  // Profit = 1000 - 200 - 400 - 100. GST = 50 - 10 - 20 - 5.
  expect({
    profit: card("profit-loss", "Net Profit (CAD)"),
    liability: -balance("Sales Taxes Payable"),
    owing: card("tax-summary", "Net Tax Owing"),
  }).toEqual({ profit: 300, liability: 15, owing: 15 });
});
