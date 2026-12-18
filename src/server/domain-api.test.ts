import { afterEach, describe, expect, it } from "vite-plus/test";
import { invoices } from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

describe("documents", () => {
  it("sends a CSP header on document HTML", async () => {
    await setupOwner();
    t!.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        outstanding: "100.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();

    const html = await t!.app.request("https://books.example.com/api/invoices/1001/pdf", {
      headers: { Cookie: t!.getCookie() },
    });
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toMatch(/default-src 'none'/);

    // The public portal (token-scoped PDFs, accept) is tested against the ops in src/server/ops/public.test.ts.
  });
});

describe("business settings", () => {
  it("seeds expense categories at setup, persists fiscal year and timezone, and allows the expenseDuplicates section", async () => {
    await setupOwner();
    const cats = t!.sqlite.prepare("SELECT COUNT(*) AS n FROM expense_categories").get() as {
      n: number;
    };
    expect(cats.n).toBeGreaterThan(5);

    expect(
      (await t!.request("PUT", "/api/settings/finance", { fiscalYearStart: "July" })).status,
    ).toBe(200);
    const row = t!.sqlite
      .prepare("SELECT fiscal_year_end, raw_json FROM business_settings")
      .get() as { fiscal_year_end: string; raw_json: string };
    expect(row.fiscal_year_end).toBe("06-30");
    expect(JSON.parse(row.raw_json).timezone).toBe("America/New_York");
    // Saving other finance fields keeps the fiscal year end.
    await t!.request("PUT", "/api/settings/finance", { taxName: "VAT" });
    expect(
      (
        t!.sqlite.prepare("SELECT fiscal_year_end FROM business_settings").get() as {
          fiscal_year_end: string;
        }
      ).fiscal_year_end,
    ).toBe("06-30");

    const dup = await t!.request("PUT", "/api/settings/expenseDuplicates", {
      ignoredGroups: ["a|1|USD"],
    });
    expect(dup.status).toBe(200);
    expect((await t!.request("GET", "/api/settings/expenseDuplicates")).json).toEqual({
      ignoredGroups: ["a|1|USD"],
    });
    expect((await t!.request("PUT", "/api/settings/auth", { x: 1 })).status).toBe(400);
  });
});

describe("fiscal year end", () => {
  it('accepts the "June 30" the settings form sends, and reports and the dashboard use the fiscal year', async () => {
    await setupOwner();
    // The form sends the whole section, including the stale default fiscalYearStart.
    const put = await t!.request("PUT", "/api/settings/finance", {
      fiscalYearStart: "January",
      fiscalYearEnd: "June 30",
    });
    expect(put.status).toBe(200);
    expect(put.json.data.fiscalYearEnd).toBe("June 30");
    expect(put.json.data.fiscalYearStart).toBe("July");
    expect(
      (
        t!.sqlite.prepare("SELECT fiscal_year_end FROM business_settings").get() as {
          fiscal_year_end: string;
        }
      ).fiscal_year_end,
    ).toBe("06-30");
    expect((await t!.request("GET", "/api/business-profile")).json.fiscalYearStartMonth).toBe(7);

    const pl = await t!.request("GET", "/api/reports/profit-loss");
    expect(pl.status).toBe(200);
    expect(pl.json.period.start.slice(5)).toBe("07-01");
    expect(pl.json.period.end.slice(5)).toBe("06-30");
    expect(Number(pl.json.period.end.slice(0, 4))).toBe(
      Number(pl.json.period.start.slice(0, 4)) + 1,
    );

    const dash = await t!.request("GET", "/api/dashboard?year=2026");
    expect(dash.status).toBe(200);
    expect(dash.json.profitAndLoss.months.map((m: { month: string }) => m.month)).toEqual([
      "2026-07",
      "2026-08",
      "2026-09",
      "2026-10",
      "2026-11",
      "2026-12",
      "2027-01",
      "2027-02",
      "2027-03",
      "2027-04",
      "2027-05",
      "2027-06",
    ]);
    expect(dash.json.profitAndLoss.months[0].label).toBe("Jul");

    // Unreadable values are refused with a clear message instead of silently becoming January.
    const bad = await t!.request("PUT", "/api/settings/finance", { fiscalYearEnd: "Smarch 40" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/Fiscal year end/);
    expect((await t!.request("GET", "/api/business-profile")).json.fiscalYearStartMonth).toBe(7);
  });
});

describe("settings validation", () => {
  it("rejects values that aren't Stripe keys, and accepts real-looking ones", async () => {
    await setupOwner();
    const bad = await t!.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripeSecretKey: "not-a-stripe-key",
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/sk_live_ or sk_test_/);
    const publishable = await t!.request("PUT", "/api/settings/payments", {
      stripeSecretKey: "pk_test_abcdef123456",
    });
    expect(publishable.status).toBe(400);
    const badHook = await t!.request("PUT", "/api/settings/payments", {
      stripeWebhookSecret: "sk_test_abcdef123456",
    });
    expect(badHook.status).toBe(400);
    expect(badHook.json.error).toMatch(/whsec_/);
    expect((await t!.request("GET", "/api/settings/payments")).json.stripeSecretKeySet).not.toBe(
      true,
    );

    const ok = await t!.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripeSecretKey: "sk_test_abcdef123456",
      stripeWebhookSecret: "whsec_abcdef123456",
    });
    expect(ok.status).toBe(200);
    expect(
      (
        await t!.request("PUT", "/api/settings/payments", {
          stripeSecretKey: "rk_live_abcdef123456",
        })
      ).status,
    ).toBe(200);
  });

  it("lets the number and date format (locale) change after onboarding", async () => {
    await setupOwner();
    expect((await t!.request("PUT", "/api/settings/business", { locale: "fr-CA" })).status).toBe(
      200,
    );
    expect((await t!.request("GET", "/api/business-profile")).json.locale).toBe("fr-CA");
    const bad = await t!.request("PUT", "/api/settings/business", { locale: "not a locale!" });
    expect(bad.status).toBe(400);
    expect((await t!.request("GET", "/api/business-profile")).json.locale).toBe("fr-CA");
  });
});

describe("team and banking guards", () => {
  it("refuses to archive your own account", async () => {
    await setupOwner();
    const me = await t!.request("GET", "/api/auth/session");
    const id = me.json.user.sourceId ?? me.json.user.id;
    const res = await t!.request("PUT", `/api/team-members/${id}`, { status: "Archived" });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/your own account/);
  });
});
