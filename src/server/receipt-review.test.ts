/**
 * Regression test for #161: an emailed receipt waiting for review must not touch the books, even
 * in a locked period. Contributed with the issue report (prepared with Codex), adapted to drafts:
 * the receipt waits in `expense_drafts` until someone saves it, and the lock date applies then.
 */
import { beforeEach, afterEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";
import { configureAiBinding } from "./ai/decider";
import { ingestReceiptEmail } from "./receipts/inbox";
import { writeSettingsSection } from "./settings-store";
import { createTeamMemberRecord } from "./services/auth-service";
let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

function draftCount() {
  return (app.sqlite.prepare("SELECT count(*) AS n FROM expense_drafts").get() as { n: number }).n;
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
  configureAiBinding(null);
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

for (const locked of [false, true]) {
  it("keeps an emailed receipt out of reports until review, lock=" + locked, async () => {
    if (locked) await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
    writeSettingsSection(app.db, "ai", { provider: "cloudflare", receiptScanning: true });
    createTeamMemberRecord(
      app.db,
      { email: "test@example.com", firstName: "Test", role: "employee" },
      { status: "Active" },
    );
    configureAiBinding({
      async run(_model, inputs) {
        if (inputs.questions)
          return {
            answers: { category: { choice: "none", probabilities: { none: 1 }, confidence: 1 } },
          };
        return {
          response: {
            vendor: "Example Merchant",
            date: "2026-11-10",
            total: 105,
            tax: 5,
            taxName: "GST",
            currency: "CAD",
          },
        };
      },
    });
    const balances = () => ({
      expense: card("profit-loss", "Total Expenses"),
      tax: card("tax-summary", "Taxes Paid (Expenses)"),
      cash: balance("Cash"),
    });
    const before = balances();
    expect(before).toEqual({ expense: 0, tax: 0, cash: 0 });
    const result = await ingestReceiptEmail(app.services, {
      from: "test@example.com",
      subject: "Test receipt",
      messageId: "receipt-1@example.com",
      attachments: [
        {
          filename: "test.png",
          bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]),
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.drafts).toHaveLength(1);
    expect(draftCount()).toBe(1);
    expect(app.sqlite.prepare("SELECT count(*) AS n FROM expenses").get()).toEqual({ n: 0 });
    expect(balances()).toEqual(before);

    // The draft is listed for review under "Review".
    const drafts = (await api("GET", "expenses/drafts")) as Array<{ sourceId: string }>;
    expect(drafts.map((d) => d.sourceId)).toEqual(result.drafts);

    // Saving posts it, with the lock date checked at that moment.
    const { status } = await app.request("POST", "/api/expenses/drafts/" + result.drafts[0], {});
    if (locked) {
      expect(status).toBe(409);
      expect(draftCount()).toBe(1);
      expect(balances()).toEqual(before);
    } else {
      expect(status).toBe(201);
      expect(draftCount()).toBe(0);
      expect(balances()).toEqual({ expense: 100, tax: 5, cash: -105 });
    }
  });
}

it("discards a receipt waiting for review without touching the books", async () => {
  writeSettingsSection(app.db, "ai", { provider: "cloudflare", receiptScanning: true });
  createTeamMemberRecord(
    app.db,
    { email: "test@example.com", firstName: "Test", role: "employee" },
    { status: "Active" },
  );
  configureAiBinding({
    async run(_model, inputs) {
      if (inputs.questions) return { answers: {} };
      return { response: { vendor: "Example Merchant", date: "2026-11-10", total: 20 } };
    },
  });
  const result = await ingestReceiptEmail(app.services, {
    from: "test@example.com",
    subject: "Test receipt",
    messageId: "receipt-2@example.com",
    attachments: [
      { filename: "test.png", bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]) },
    ],
  });
  if (!result.ok) throw Error(result.reason);
  await api("DELETE", "expenses/drafts/" + result.drafts[0]);
  expect(draftCount()).toBe(0);
  expect(app.sqlite.prepare("SELECT count(*) AS n FROM expenses").get()).toEqual({ n: 0 });
  // The receipt stays in Uploads.
  expect(app.sqlite.prepare("SELECT count(*) AS n FROM files").get()).toEqual({ n: 1 });
  const { status } = await app.request("DELETE", "/api/expenses/drafts/" + result.drafts[0]);
  expect(status).toBe(404);
});
