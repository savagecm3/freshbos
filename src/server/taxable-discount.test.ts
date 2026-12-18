// Regression test for #173, contributed by the issue reporter (prepared with Codex): reports must use
// the exact per-line discount allocation the invoice itself uses.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";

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
let client: string;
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
const endDec = "2026-12-31";
const report = (kind: string, end: string, start = "2026-11-01", method = "accrual") =>
  runReport(app.db, kind, { currency: "CAD", method, start, end, asOf: end });
function card(r: ReturnType<typeof runReport>, label: string) {
  return cents(r.summaryCards?.find((c) => c.label === label)?.value);
}

for (const unit of [1000, 1005]) {
  it("reconciles two " + unit + " cent items after 10% off at sale", async () => {
    const inv = await create("invoices", {
      clientSourceId: client,
      createDate: "2026-11-30",
      dueDate: "2026-12-20",
      status: "sent",
      currencyCode: "CAD",
      discountValue: 10,
      lines: ["First", "Second"].map((name) => ({ ...line(unit), name })),
    });
    const summary = report("tax-summary", endDec);
    const net = (unit * 2 * 9) / 10;
    // Both line and combined rounding yield 90 cents for these two examples.
    const actual = {
      gross: cents(inv.amount),
      gst: card(summary, "Taxes Billed (Sales)"),
      income: card(report("profit-loss", endDec), "Total Income"),
      taxable: cents(summary.rows.find((r) => r.label === "GST")?.cells[1]),
      items: card(report("item-sales", endDec), "Total Revenue"),
    };
    const expected = { gross: net + 90, gst: 90, income: net, taxable: net, items: net };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
}
