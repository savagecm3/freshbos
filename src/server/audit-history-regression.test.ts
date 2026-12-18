// Regression test for #171, contributed with the issue by its reporter (prepared with Codex) and
// kept as written apart from its diagnostic console output: a changed amount and a save of the
// same amount must be told apart in the Audit Log's stored events, with the values before and after.
// Freshbos v0.4.0. Only the in-memory test app and fictional CAD data.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { financialLockDate } from "./repositories/lock-date";
import { resetRateLimit } from "./services/auth-store";
import { appEvents } from "../db/schema";
import { asc } from "drizzle-orm";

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

// Compare complete stored payloads. The UI displays a shortened version. Use the same
// object in the same company under the same login. Compare values, ignoring the event envelope's ID and time.
function audit(type: string) {
  const events = app.db
    .select()
    .from(appEvents)
    .orderBy(asc(appEvents.id))
    .all()
    .filter((e) => e.type === type);
  const rows = runReport(app.db, "audit-log", {
    start: "2020-01-01",
    end: "2099-12-31",
    currency: "CAD",
  }).rows.filter((r) => r.cells[0] === type);
  return { payloads: events.map((e) => e.payloadJson), rows: rows.map((r) => r.cells) };
}

it("distinguishes a changed expense amount from saving the same amount", async () => {
  const e = await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date: "2026-11-10",
    amount: 100,
  });
  const save = async (amount: number) => {
    await api("PUT", "resources/expenses/" + e.sourceId, { amount });
    return november().expense;
  };
  const totals = [november().expense, await save(100), await save(140), await save(100)];
  expect(totals).toEqual([100, 100, 140, 100]);
  const log = audit("expenses.update");
  // Diagnostic for 0.4.0. A unique event ID alone would not prove reconstruction.
  // Adapt this to the chosen history API if the log points to separate revisions.
  expect(log.payloads.length).toBeGreaterThanOrEqual(2);
  const [increase, restore] = log.payloads.slice(-2);
  const amounts = (x: unknown): number[] => {
    if (x && typeof x === "object") return Object.values(x).flatMap(amounts);
    if (typeof x !== "number" && typeof x !== "string") return [];
    const n = Number(x);
    return [100, 140].includes(n) ? [n] : [10000, 14000].includes(n) ? [n / 100] : [];
  };
  // Accept amounts in dollars or cents. Require evidence for both values in each change.
  for (const entry of [increase, restore]) {
    expect(amounts(entry)).toEqual(expect.arrayContaining([100, 140]));
  }
  expect(increase).not.toEqual(restore);
});
