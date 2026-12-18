// Regression test for #172, contributed by the issue reporter (GitHub: ApicVir) and added as
// written: a 100.00 + 5.00 GST sale and bill paid in one, three same-day and three monthly
// payments must keep net, tax and cash exact on the cash basis, period by period.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";

let app: ReturnType<typeof createTestApp>;
const cents = (n: unknown) => {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing monetary value");
  return Math.round(Number(n) * 100) || 0;
};
const money = (n: number) => (n / 100).toFixed(2);
const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
const create = (what: string, body: unknown) => api("POST", "resources/" + what, body);
let vendor: string, client: string;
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
  vendor = (await create("billVendors", { name: "Example Vendor", currencyCode: "CAD" })).sourceId;
  client = (await create("clients", { organization: "Example Customer", currencyCode: "CAD" }))
    .sourceId;
});
afterEach(() => app.close());
const line = (n: number) => ({
  name: "Example product",
  qty: 1,
  unitCost: n / 100,
  taxName1: "GST",
  taxPercent1: 5,
});
const sale = (net: number, date: string) =>
  create("invoices", {
    clientSourceId: client,
    createDate: date,
    dueDate: date,
    status: "sent",
    currencyCode: "CAD",
    lines: [line(net)],
  });
const invoicePayment = (id: string, n: number, date: string) =>
  create("payments", { invoiceSourceId: id, amount: n / 100, date, type: "Bank Transfer" });
const bill = (net: number, tax: number, date: string) => ({
  vendorSourceId: vendor,
  title: "Example Vendor",
  bill_number: "B-1",
  category: "Supplies",
  currencyCode: "CAD",
  currency: "CAD",
  status: "unpaid",
  issue_date: date,
  due_date: date,
  subtotal: money(net),
  tax: money(tax),
  amount: money(net + tax),
  taxName: "GST",
});
const billPayment = (id: string, n: number, date: string) =>
  create("billPayments", {
    billSourceId: id,
    vendorSourceId: vendor,
    currencyCode: "CAD",
    date,
    amount: money(n),
    type: "Bank Transfer",
  });
const endDec = "2026-12-31";
const report = (kind: string, end: string, start = "2026-11-01", method = "accrual") =>
  runReport(app.db, kind, { currency: "CAD", method, start, end, asOf: end });
function card(r: ReturnType<typeof runReport>, label: string) {
  return cents(r.summaryCards?.find((c) => c.label === label)?.value);
}

const plans = [
  { id: "one payment", parts: [10500], months: [0] },
  { id: "three payments on one day", parts: [3500, 3500, 3500], months: [0, 0, 0] },
  { id: "three payments in three months", parts: [3500, 3500, 3500], months: [0, 1, 2] },
].map((p) => ({ ...p, net: 10000, tax: 500 }));

// No assumption about which payment gets a rounding cent. Check totals in cents across disjoint periods.
const intervals = [
  ["2026-10-01", "2026-10-31"],
  ["2026-11-01", "2026-11-30"],
  ["2026-12-01", "2026-12-31"],
];
function cashReport(side: string, start: string, end: string) {
  const pl = report("profit-loss", end, start, "cash");
  const summary = report("tax-summary", end, start, "cash");
  return {
    net: card(pl, side === "purchase" ? "Total Expenses" : "Total Income"),
    tax: card(summary, side === "purchase" ? "Taxes Paid (Expenses)" : "Taxes Billed (Sales)"),
  };
}
for (const side of ["purchase", "sale"]) {
  for (const plan of plans) {
    const id = side + "-" + plan.id;
    it(id + " conserves net, tax and cash across periods", async () => {
      const begin = intervals[0][0];
      const purchase = side === "purchase";
      const document = purchase
        ? await create("bills", bill(plan.net, plan.tax, begin))
        : await sale(plan.net, begin);
      const monthlyCash = [0, 0, 0];
      for (const [i, part] of plan.parts.entries()) {
        const m = plan.months[i];
        await (purchase ? billPayment : invoicePayment)(document.sourceId, part, intervals[m][1]);
        monthlyCash[m] += part;
      }
      const whole = cashReport(side, begin, endDec);
      const periods = intervals.map(([a, b]) => cashReport(side, a, b));
      const sum = { net: total(periods.map((x) => x.net)), tax: total(periods.map((x) => x.tax)) };
      const asPosted = report("trial-balance", endDec, begin).rows;
      const cash = total(
        asPosted
          .filter((r) => r.label.startsWith("Cash ("))
          .map((r) => cents(r.cells[1]) - cents(r.cells[2])),
      );
      const actual = {
        cash: purchase ? -cash : cash,
        whole,
        sum,
        monthlyCash: periods.map((x) => x.net + x.tax),
      };
      const split = { net: plan.net, tax: plan.tax };
      const expected = { cash: plan.net + plan.tax, whole: split, sum: split, monthlyCash };
      expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
    });
  }
}
