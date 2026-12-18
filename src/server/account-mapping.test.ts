// Regression tests for #162 (account mapping and per-tax recoverability), contributed by ApicVir in
// the issue. Freshbos maps by role unless told otherwise, so the custom-chart case maps the category
// and the tax to their accounts, like FreshBooks maps expense categories to accounts.
import { beforeEach, afterEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";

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

function expense(extra: Record<string, unknown> = {}) {
  return api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date: "2026-11-10",
    amount: 105,
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "5.00",
    taxInclusive: true,
    ...extra,
  });
}
function seedCustomChart() {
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

async function gstSourceId(): Promise<string> {
  const taxes = (await api("GET", "resources/taxes")) as Array<{ sourceId: string; name: string }>;
  return taxes.find((t) => t.name === "GST")!.sourceId;
}

it("uses the matching expense and GST accounts in a custom chart", async () => {
  seedCustomChart();
  const cat = await api("POST", "resources/expenseCategories", {
    category: "Rent Expense",
    name: "Rent Expense",
    accountSourceId: "acc-5200",
  });
  await api("PUT", `resources/taxes/${await gstSourceId()}`, { accountSourceId: "acc-2100" });
  await expense({ categorySourceId: cat.sourceId });
  expect(card("profit-loss", "Total Expenses")).toBe(100);
  expect({
    rent: balance("Rent Expense"),
    vehicle: balance("Vehicle Expense"),
    gst: balance("GST/HST Payable"),
    provincial: balance("Provincial Taxes"),
  }).toEqual({ rent: 100, vehicle: 0, gst: 5, provincial: 0 });
});

it("without a mapping, posts to the first fitting account and flags the ambiguity", async () => {
  seedCustomChart();
  // "Office Rent" matches no account by name, so the category keeps the role default.
  const cat = await api("POST", "resources/expenseCategories", { category: "Office Rent" });
  await expense({ categorySourceId: cat.sourceId });
  // Unchanged default: the first expense account added, and the only liability named like a tax.
  expect({
    rent: balance("Rent Expense"),
    vehicle: balance("Vehicle Expense"),
    provincial: balance("Provincial Taxes"),
  }).toEqual({ rent: 0, vehicle: 100, provincial: 5 });
  const accounts = (await api("GET", "resources/journalEntryAccounts")) as Array<{
    sourceId: string;
    defaultFor: string[];
    alsoFits: string[];
  }>;
  const byId = new Map(accounts.map((a) => [a.sourceId, a]));
  expect(byId.get("acc-5100")?.defaultFor).toContain("Expenses");
  expect(byId.get("acc-5200")?.alsoFits).toContain("Expenses");
  expect(byId.get("acc-2200")?.alsoFits).toEqual([]);
});

it("refuses a mapping to an account of the wrong type", async () => {
  seedCustomChart();
  const { status } = await app.request("PUT", `/api/resources/taxes/${await gstSourceId()}`, {
    accountSourceId: "acc-5200",
  });
  expect(status).toBe(400);
});

// Requested policy for this example: GST recoverable, PST in cost.
it("can separate recoverable GST from non-recoverable PST on one expense", async () => {
  await api("POST", "resources/taxes", { name: "PST", amount: "7", recoverable: false });
  await expense({ amount: 112, taxName2: "PST", taxAmount2: "7.00", taxPercent2: "7" });
  expect(balance("Cash")).toBe(-112);
  expect({
    cost: card("profit-loss", "Total Expenses"),
    recoverable: balance("Sales Taxes Payable"),
  }).toEqual({ cost: 107, recoverable: 5 });
});

it("keeps every expense tax recoverable by default", async () => {
  await api("POST", "resources/taxes", { name: "PST", amount: "7" });
  await expense({ amount: 112, taxName2: "PST", taxAmount2: "7.00", taxPercent2: "7" });
  expect({
    cost: card("profit-loss", "Total Expenses"),
    recoverable: balance("Sales Taxes Payable"),
    paid: card("tax-summary", "Taxes Paid (Expenses)"),
  }).toEqual({ cost: 100, recoverable: 12, paid: 12 });
});

it("leaves non-recoverable tax out of Taxes Paid on the Sales Tax Summary", async () => {
  await api("POST", "resources/taxes", { name: "PST", amount: "7", recoverable: false });
  await expense({ amount: 112, taxName2: "PST", taxAmount2: "7.00", taxPercent2: "7" });
  expect(card("tax-summary", "Taxes Paid (Expenses)")).toBe(5);
  expect(card("tax-summary", "Net Tax Owing")).toBe(-5);
  expect(balance("Sales Taxes Payable")).toBe(5);
});

// The reporter's first #162 test. The Rent Expense category is created after the chart, so it maps
// to the Rent Expense account by its exact name. The one added line maps GST: "GST" isn't exactly
// "GST/HST Payable", and the tax was created (in beforeEach) before this chart existed.
it("uses the matching expense and GST accounts in a custom chart (as reported)", async () => {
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
  const cat = await api("POST", "resources/expenseCategories", {
    category: "Rent Expense",
    name: "Rent Expense",
  });
  await api("PUT", `resources/taxes/${await gstSourceId()}`, { accountSourceId: "acc-2100" });
  await expense({ categorySourceId: cat.sourceId });
  expect(card("profit-loss", "Total Expenses")).toBe(100);
  expect({
    rent: balance("Rent Expense"),
    vehicle: balance("Vehicle Expense"),
    gst: balance("GST/HST Payable"),
    provincial: balance("Provincial Taxes"),
  }).toEqual({ rent: 100, vehicle: 0, gst: 5, provincial: 0 });
});

it("maps a new tax to the liability account with exactly its name, and only then", async () => {
  seedCustomChart();
  const hst = await api("POST", "resources/taxes", { name: "gst/hst payable", amount: "13" });
  const pst = await api("POST", "resources/taxes", { name: "PST", amount: "7" });
  expect([hst.accountSourceId, pst.accountSourceId]).toEqual(["acc-2100", null]);
});

it("never moves an existing category when a same-name account is added later", async () => {
  const cat = await api("POST", "resources/expenseCategories", { category: "Rent Expense" });
  seedCustomChart();
  const later = await api("POST", "resources/expenseCategories", { category: "vehicle expense " });
  const listed = (await api("GET", "resources/expenseCategories")) as Array<{
    sourceId: string;
    accountSourceId: string | null;
  }>;
  const byId = new Map(listed.map((c) => [c.sourceId, c.accountSourceId]));
  expect([byId.get(cat.sourceId), byId.get(later.sourceId)]).toEqual([null, "acc-5100"]);
});
