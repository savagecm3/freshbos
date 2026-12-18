// Regression test for #174, contributed by the issue reporter (prepared with Codex): an imported
// single-rate invoice keeps its source net, gross and GST whichever rounding produced the total.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";

import { importDomainRecord } from "../importers";
let app: ReturnType<typeof createTestApp>;
const cents = (n: unknown) => {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing monetary value");
  return Math.round(Number(n) * 100) || 0;
};
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
const create = (what: string, body: unknown) => api("POST", "resources/" + what, body);

beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp(
    {},
    {
      fetch: async () => {
        throw Error("No network");
      },
    },
  );
  await api("POST", "setup", {
    business: {
      name: "Example Store",
      currency: "CAD",
      country: "CA",
      timezone: "America/Vancouver",
      province: "British Columbia",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  await create("taxes", { name: "GST", amount: "5", recoverable: true });
});
afterEach(() => app.close());
const endDec = "2026-12-31";
const report = (kind: string, end: string, start = "2026-11-01", method = "accrual") =>
  runReport(app.db, kind, { currency: "CAD", method, start, end, asOf: end });
function card(r: ReturnType<typeof runReport>, label: string) {
  return cents(r.summaryCards?.find((c) => c.label === label)?.value);
}

const money = (cents: number) => ({ amount: (cents / 100).toFixed(2), code: "CAD" });
for (const [unit, tax] of [
  [1010, 102],
  [1010, 101],
  [1009, 100],
  [1009, 101],
]) {
  it("preserves two " + unit + " cent lines and " + tax + " cents GST", () => {
    const net = unit * 2;
    const gross = net + tax;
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
        discount_value: "0",
        discount_total: money(0),
        amount: money(gross),
        paid: money(0),
        outstanding: money(gross),
        lines: [1, 2].map((lineid) => ({
          lineid,
          invoiceid: 1,
          qty: "1",
          name: "Example " + lineid,
          unit_cost: money(unit),
          amount: money(unit),
          taxName1: "GST",
          taxAmount1: "5",
          taxAmount2: "0",
          compounded_tax: false,
        })),
      },
    );
    const tb = report("trial-balance", endDec);
    function balance(name: string) {
      const row = tb.rows.find((r) => r.label.startsWith(name + " ("));
      return cents(row?.cells[1]) - cents(row?.cells[2]);
    }
    const summary = report("tax-summary", endDec);
    const actual = {
      receivable: balance("Accounts Receivable"),
      liability: -balance("Sales Taxes Payable"),
      gst: card(summary, "Taxes Billed (Sales)"),
      income: card(report("profit-loss", endDec), "Total Income"),
      taxable: cents(summary.rows.find((r) => r.label === "GST")?.cells[1]),
    };
    const expected = { receivable: gross, liability: tax, gst: tax, income: net, taxable: net };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
}

// Freshbos's own cases for #174: when the source total isn't explained by one tax rounded per line
// or on the combined base, the tax stays what the rates charge and the difference is its own line.
function importLines(gross: number, lines: Array<{ unit: number; tax: string; rate: string }>) {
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
      id: 2,
      invoiceid: 2,
      invoice_number: "TEST02",
      create_date: "2026-11-01",
      due_date: "2026-11-30",
      vis_state: 0,
      status: 2,
      v3_status: "sent",
      currency_code: "CAD",
      discount_value: "0",
      discount_total: money(0),
      amount: money(gross),
      paid: money(0),
      outstanding: money(gross),
      lines: lines.map((l, i) => ({
        lineid: i + 1,
        invoiceid: 2,
        qty: "1",
        name: "Example " + (i + 1),
        unit_cost: money(l.unit),
        amount: money(l.unit),
        taxName1: l.tax,
        taxAmount1: l.rate,
        taxAmount2: "0",
        compounded_tax: false,
      })),
    },
  );
  const tb = report("trial-balance", endDec);
  const balance = (name: string) => {
    const row = tb.rows.find((r) => r.label.startsWith(name + " ("));
    return cents(row?.cells[1]) - cents(row?.cells[2]);
  };
  const summary = report("tax-summary", endDec);
  const stored = app.sqlite
    .prepare("SELECT name, amount FROM invoice_lines WHERE invoice_source_id = '2' ORDER BY id")
    .all() as Array<{ name: string; amount: string }>;
  return {
    receivable: balance("Accounts Receivable"),
    taxBilled: card(summary, "Taxes Billed (Sales)"),
    income: card(report("profit-loss", endDec), "Total Income"),
    lines: stored.map((l) => [l.name, cents(l.amount)]),
  };
}

it("records a mixed-rate rounding difference as its own line, not in tax", async () => {
  await create("taxes", { name: "PST", amount: "7", recoverable: true });
  // Per line: 5% of 10.10 = 0.51 (×2) and 7% of 10.10 = 0.71 → 1.73 of tax; the source says 1.72.
  const lines = [
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "PST", rate: "7" },
  ];
  expect(importLines(3030 + 172, lines)).toEqual({
    receivable: 3202,
    taxBilled: 173,
    income: 3029,
    lines: [
      ["Example 1", 1010],
      ["Example 2", 1010],
      ["Example 3", 1010],
      ["Rounding difference", -1],
    ],
  });
});

it("keeps a difference no rounding explains out of tax, on an import difference line", () => {
  const lines = [
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "GST", rate: "5" },
  ];
  expect(importLines(2020 + 102 + 500, lines)).toEqual({
    receivable: 2622,
    taxBilled: 102,
    income: 2520,
    lines: [
      ["Example 1", 1010],
      ["Example 2", 1010],
      ["Import difference", 500],
    ],
  });
});

it("adds no line when the lines and their taxes make the total", () => {
  const lines = [
    { unit: 1010, tax: "GST", rate: "5" },
    { unit: 1010, tax: "GST", rate: "5" },
  ];
  expect(importLines(2122, lines).lines).toHaveLength(2);
});
