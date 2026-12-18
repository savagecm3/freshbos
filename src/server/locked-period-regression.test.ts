// Regression tests for #170: a settings change must not move the numbers of a locked period.
// The first test is the reproduction contributed by ApicVir in the issue (tax rename), kept as
// written apart from this header and its diagnostic output (console log and Audit Log dump; the
// Audit Log is #171). The tests after it cover the
// other cases the issue asks for: Recoverable, account remaps, category changes and reopening.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { financialLockDate } from "./repositories/lock-date";
import { resetRateLimit } from "./services/auth-store";
import { syncPeriodCloses } from "./repositories/period-closes";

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
      name: "Example Store",
      currency: "CAD",
      country: "CA",
      province: "British Columbia",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

function november() {
  function value(kind: string, label: string) {
    const report = runReport(app.db, kind, {
      start: "2026-11-01",
      end: "2026-11-30",
      asOf: "2026-11-30",
      currency: "CAD",
      method: "accrual",
    });
    const v = report.summaryCards?.find((c) => c.label === label)?.value;
    if (v === undefined) throw Error("Missing " + label);
    return Number(v);
  }
  const cash = runReport(app.db, "trial-balance", {
    start: "2026-11-01",
    end: "2026-11-30",
    asOf: "2026-11-30",
    currency: "CAD",
    method: "accrual",
  })
    .rows.filter((r) => r.label.startsWith("Cash ("))
    .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
  return {
    cash,
    lock: financialLockDate(app.db),
    expense: value("profit-loss", "Total Expenses"),
    profit: value("profit-loss", "Net Profit (CAD)"),
    netTax: value("tax-summary", "Net Tax Owing"),
  };
}

it("keeps a locked close reproducible when a tax label changes", async () => {
  await api("POST", "resources/taxes", { name: "GST", amount: "5", recoverable: true });
  const pst = await api("POST", "resources/taxes", {
    name: "PST",
    amount: "7",
    recoverable: false,
  });
  const receipt = await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date: "2026-11-10",
    amount: 112,
    taxInclusive: true,
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "5.00",
    taxName2: "PST",
    taxPercent2: "7",
    taxAmount2: "7.00",
  });
  await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
  const url = "resources/expenses/" + receipt.sourceId;
  expect((await app.request("PUT", "/api/" + url, { notes: "Blocked" })).status).toBe(409);
  const original = await api("GET", url);
  const before = november();
  expect(before).toEqual({
    cash: -112,
    lock: "2026-11-30",
    expense: 107,
    profit: -107,
    netTax: -5,
  });
  const key = "resources/taxes/" + pst.sourceId;
  const readTax = async () => {
    const tax = await api("GET", key);
    return {
      id: tax.sourceId,
      name: tax.name,
      rate: Number(tax.amount),
      recoverable: Boolean(tax.recoverable),
      account: tax.accountSourceId ?? null,
    };
  };
  const settings = await readTax();
  const save = (name: string) =>
    app.request("PUT", "/api/" + key, {
      name,
      rate: 7,
      amount: "7",
      number: null,
      taxNumber: null,
      compound: false,
      recoverable: false,
      accountSourceId: settings.account,
    });
  expect((await save("PST")).status).toBe(200);
  const unchanged = november();
  expect(unchanged).toEqual(before);
  const rename = await save("BC PST");
  expect([200, 409]).toContain(rename.status);
  const during = november();
  if (rename.status === 200) expect(await readTax()).toEqual({ ...settings, name: "BC PST" });
  const sameReceipt = JSON.stringify(original) === JSON.stringify(await api("GET", url));
  if (rename.status === 200) expect((await save("PST")).status).toBe(200);
  const restored = november();
  expect(await readTax()).toEqual(settings);
  expect(sameReceipt).toBe(true);
  expect(restored).toEqual(before);
  expect(during).toEqual(before);
});

// ---- The other settings that feed the ledger and reports (#170) ----

function report(kind: string, start: string, end: string) {
  return runReport(app.db, kind, { start, end, asOf: end, currency: "CAD", method: "accrual" });
}
function card(kind: string, label: string, start: string, end: string) {
  const v = report(kind, start, end).summaryCards?.find((c) => c.label === label)?.value;
  if (v === undefined) throw Error("Missing " + label);
  return Number(v);
}
/** One month's expense total and net tax owing. */
function month(start: string, end: string) {
  return {
    expense: card("profit-loss", "Total Expenses", start, end),
    netTax: card("tax-summary", "Net Tax Owing", start, end),
  };
}
const NOV = ["2026-11-01", "2026-11-30"] as const;
const DEC = ["2026-12-01", "2026-12-31"] as const;
/** Trial balance (debit positive) of the accounts whose label starts with `name (`, as of `end`. */
function balance(name: string, end: string) {
  return report("trial-balance", "2026-01-01", end)
    .rows.filter((r) => r.label.startsWith(name + " ("))
    .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
}
const lock = (date: string) => api("PUT", "settings/accounting", { financialLockDate: date });
function gstExpense(date: string, extra: Record<string, unknown> = {}) {
  return api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date,
    amount: 105,
    taxInclusive: true,
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "5.00",
    ...extra,
  });
}
function seedChart() {
  // Replace the default chart in the empty in-memory test database only.
  app.sqlite.exec("DELETE FROM journal_entry_sub_accounts; DELETE FROM journal_entry_accounts");
  const insert = app.sqlite.prepare(
    "INSERT INTO journal_entry_accounts(source_id,account_number,name,account_name,account_type,currency_code,raw_json) VALUES(?,?,?,?,?,'CAD','{}')",
  );
  for (const [id, name, type] of [
    ["1100", "Example Chequing", "asset"],
    ["2100", "GST/HST Payable", "liability"],
    ["2200", "Provincial Taxes", "liability"],
    ["5100", "Vehicle Expense", "expense"],
    ["5200", "Rent Expense", "expense"],
  ])
    insert.run("acc-" + id, id, name, name, type);
}

it("keeps a locked expense's tax split when the tax's Recoverable setting changes", async () => {
  const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5", recoverable: true });
  await gstExpense("2026-11-10");
  await lock("2026-11-30");
  expect(month(...NOV)).toEqual({ expense: 100, netTax: -5 });

  await api("PUT", "resources/taxes/" + gst.sourceId, { recoverable: false });
  expect(month(...NOV)).toEqual({ expense: 100, netTax: -5 });
  // A later expense follows the new setting: its GST is part of the cost.
  await gstExpense("2026-12-10");
  expect(month(...DEC)).toEqual({ expense: 105, netTax: 0 });

  // Reopening the period applies today's settings to it.
  await lock("");
  expect(month(...NOV)).toEqual({ expense: 105, netTax: 0 });
});

it("keeps a locked expense's split when the business-wide recoverable default changes", async () => {
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  await gstExpense("2026-11-10");
  await lock("2026-11-30");
  expect(month(...NOV)).toEqual({ expense: 100, netTax: -5 });
  // The business-wide default has no screen yet: it is stored with the business settings.
  app.sqlite.exec(
    "UPDATE business_settings SET raw_json = json_set(raw_json, '$.expenseTaxRecoverable', json('false'))",
  );
  expect(month(...NOV)).toEqual({ expense: 100, netTax: -5 });
});

it("keeps locked account assignments when a category or a tax is remapped", async () => {
  seedChart();
  const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  // No mappings: the first expense account and the only liability named like a tax.
  const cat = await api("POST", "resources/expenseCategories", { category: "Office Rent" });
  await gstExpense("2026-11-10", { categorySourceId: cat.sourceId });
  await lock("2026-11-30");
  const accounts = () => ({
    vehicle: balance("Vehicle Expense", NOV[1]),
    rent: balance("Rent Expense", NOV[1]),
    provincial: balance("Provincial Taxes", NOV[1]),
    gst: balance("GST/HST Payable", NOV[1]),
  });
  const before = accounts();
  expect(before).toEqual({ vehicle: 100, rent: 0, provincial: 5, gst: 0 });

  await api("PUT", "resources/expenseCategories/" + cat.sourceId, {
    accountSourceId: "acc-5200",
  });
  await api("PUT", "resources/taxes/" + gst.sourceId, { accountSourceId: "acc-2100" });
  expect(accounts()).toEqual(before);

  // New postings use the new mappings.
  await gstExpense("2026-12-10", { categorySourceId: cat.sourceId });
  expect({
    vehicle: balance("Vehicle Expense", DEC[1]),
    rent: balance("Rent Expense", DEC[1]),
    provincial: balance("Provincial Taxes", DEC[1]),
    gst: balance("GST/HST Payable", DEC[1]),
  }).toEqual({ vehicle: 100, rent: 100, provincial: 5, gst: 5 });

  // A renamed account is still the same account: only its label changes.
  app.sqlite.exec(
    "UPDATE journal_entry_accounts SET account_name='Vehicle Costs', name='Vehicle Costs' WHERE source_id='acc-5100'",
  );
  expect(balance("Vehicle Costs", NOV[1])).toBe(100);
});

it("keeps a locked Profit and Loss when a category is renamed, moved or marked COGS", async () => {
  const office = await api("POST", "resources/expenseCategories", { category: "Studio Supplies" });
  const parent = await api("POST", "resources/expenseCategories", { category: "Overheads" });
  await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date: "2026-11-10",
    amount: 100,
    categorySourceId: office.sourceId,
  });
  await lock("2026-11-30");
  const shape = () => {
    const r = report("profit-loss", ...NOV);
    return {
      cogs: Number(r.summaryCards?.find((c) => c.label === "Cost of Goods Sold")?.value ?? 0),
      expense: Number(r.summaryCards?.find((c) => c.label === "Total Expenses")?.value),
      rows: r.rows.filter((x) => Number(x.cells.at(-1)) === 100).map((x) => x.label),
      expenseReport: report("expense-report", ...NOV).rows.map((x) => x.label),
    };
  };
  const before = shape();
  expect(before.rows).toContain("Studio Supplies");
  expect(before.expenseReport).toContain("Studio Supplies");

  await api("PUT", "resources/expenseCategories/" + office.sourceId, {
    category: "Stationery",
    parentSourceId: parent.sourceId,
    isCogs: true,
  });
  expect(shape()).toEqual(before);
});

it("keeps the still-locked part frozen when the lock date moves back", async () => {
  const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5", recoverable: true });
  await gstExpense("2026-10-10");
  await gstExpense("2026-11-10");
  await lock("2026-11-30");
  await lock("2026-10-31"); // reopens November only
  await api("PUT", "resources/taxes/" + gst.sourceId, { recoverable: false });
  expect(month("2026-10-01", "2026-10-31")).toEqual({ expense: 100, netTax: -5 });
  expect(month(...NOV)).toEqual({ expense: 105, netTax: 0 });

  // Locking November again freezes it with the settings of that moment.
  await lock("2026-11-30");
  await api("PUT", "resources/taxes/" + gst.sourceId, { recoverable: true });
  expect(month("2026-10-01", "2026-10-31")).toEqual({ expense: 100, netTax: -5 });
  expect(month(...NOV)).toEqual({ expense: 105, netTax: 0 });
});

it("records the settings of books that were locked before an upgrade, at start-up", async () => {
  const gst = await api("POST", "resources/taxes", { name: "GST", amount: "5", recoverable: true });
  await gstExpense("2026-11-10");
  await lock("2026-11-30");
  // An install locked by an older version has a lock date but no recorded settings.
  app.sqlite.exec("DELETE FROM period_closes");
  syncPeriodCloses(app.db); // what start-up runs (prepareDatabase)
  await api("PUT", "resources/taxes/" + gst.sourceId, { recoverable: false });
  expect(month(...NOV)).toEqual({ expense: 100, netTax: -5 });
  // Saving the same lock date again records nothing new.
  await lock("2026-11-30");
  const n = app.sqlite.prepare("SELECT count(*) AS n FROM period_closes").get() as { n: number };
  expect(n.n).toBe(1);
});
