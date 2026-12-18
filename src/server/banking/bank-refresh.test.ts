import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import {
  deliverNotificationEmails,
  listNotificationEmails,
} from "../notifications/notification-emails";
import { configureBankingEnv, exchangePlaidPublicToken } from "../services/banking-service";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  bankRefreshPendingAt,
  needsReconnect,
  REFRESH_INTERVAL_MS,
  runBankRefreshStep,
  syncAndTrackHealth,
} from "./bank-refresh";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  configureBankingEnv({});
  vi.unstubAllGlobals();
});

const BANKING_VARS = {
  SETTINGS_ENCRYPTION_KEY: "test-key",
  PLAID_CLIENT_ID: "client",
  PLAID_SECRET: "secret",
};

/** Plaid: `mode` says what /transactions/sync answers. */
function fakePlaid() {
  const state = { mode: "ok" as "ok" | "login_required" | "down", syncCalls: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/item/public_token/exchange")
        return Response.json({ access_token: "access-sandbox-1", item_id: "item1" });
      if (path === "/accounts/get")
        return Response.json({
          accounts: [
            {
              account_id: "acc1",
              name: "Checking",
              balances: { current: 100, iso_currency_code: "USD" },
            },
          ],
        });
      if (path === "/transactions/sync") {
        state.syncCalls++;
        if (state.mode === "login_required")
          return Response.json(
            {
              error_code: "ITEM_LOGIN_REQUIRED",
              error_message: "the login details of this item have changed",
            },
            { status: 400 },
          );
        if (state.mode === "down")
          return Response.json({ error_code: "INTERNAL_SERVER_ERROR" }, { status: 500 });
        return Response.json({ added: [], removed: [], next_cursor: "c1", has_more: false });
      }
      return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
    }),
  );
  return state;
}

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sends: Array<{ to: string[]; subject: string; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  configureBankingEnv(BANKING_VARS);
  const plaid = fakePlaid();
  await exchangePlaidPublicToken(t.db, {
    publicToken: "public-sandbox-1",
    institutionName: "First Example Bank",
  });
  const conn = () =>
    t.db
      .select()
      .from(schema.bankConnections)
      .where(eq(schema.bankConnections.sourceId, "plaid-acc1"))
      .get()!;
  const sync = () =>
    syncAndTrackHealth({ db: t.db, recordEvent: t.services.recordEvent }, "plaid-acc1", "test");
  const deliver = () => deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  return { t, plaid, conn, sync, deliver, sends };
}

describe("a bank connection that stops working", () => {
  it("is marked Disconnected and the owner is emailed once, until it works again", async () => {
    const s = await setup();
    expect(s.conn().status).toBe("connected");

    s.plaid.mode = "login_required";
    await expect(s.sync()).rejects.toThrow(/login details/);
    expect(s.conn().status).toBe("disconnected");
    await expect(s.sync()).rejects.toThrow();
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].to).toEqual([TEST_OWNER.email]);
    expect(s.sends[0].subject).toBe("Your bank connection to First Example Bank needs attention");
    expect(s.sends[0].text).toContain("stopped syncing");
    expect(s.sends[0].text).toContain("https://books.example.com/banking");
    expect(s.sends[0].text).toContain("A bank connection stops working");
    // A disconnected connection waits for the owner: no daily refresh.
    expect(bankRefreshPendingAt(s.t.db)).toBeNull();

    // Fixed (synced by hand after signing in again): Connected, and a later break emails again.
    s.plaid.mode = "ok";
    await s.sync();
    expect(s.conn().status).toBe("connected");
    s.plaid.mode = "login_required";
    await expect(s.sync()).rejects.toThrow();
    await s.deliver();
    expect(s.sends).toHaveLength(2);
  });

  it("a passing outage isn't a break: nothing is sent and the next refresh tries again", async () => {
    const s = await setup();
    s.plaid.mode = "down";
    await expect(s.sync()).rejects.toThrow();
    expect(s.conn().status).toBe("connected");
    await s.deliver();
    expect(s.sends).toHaveLength(0);
    expect(listNotificationEmails(s.t.db)).toHaveLength(0);
  });

  it("sends nothing when the setting is off", async () => {
    const s = await setup();
    writeSettingsSection(s.t.db, "notifications", { bankConnectionBroken: false });
    s.plaid.mode = "login_required";
    await expect(s.sync()).rejects.toThrow();
    expect(s.conn().status).toBe("disconnected");
    await s.deliver();
    expect(s.sends).toHaveLength(0);
  });
});

describe("daily refresh", () => {
  it("refreshes each live connection once a day and finds a break on its own", async () => {
    const s = await setup();
    const callsAfterConnect = s.plaid.syncCalls;
    const due = bankRefreshPendingAt(s.t.db)!;
    expect(due).toBeGreaterThan(Date.now() + REFRESH_INTERVAL_MS - 60_000);

    const step = (now: number) =>
      runBankRefreshStep({
        db: s.t.db,
        recordEvent: s.t.services.recordEvent,
        vars: BANKING_VARS,
        now: new Date(now),
      });
    // Not due yet.
    await step(Date.now());
    expect(s.plaid.syncCalls).toBe(callsAfterConnect);

    s.plaid.mode = "login_required";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const next = await step(due + 1000);
    spy.mockRestore();
    expect(s.plaid.syncCalls).toBe(callsAfterConnect + 1);
    expect(s.conn().status).toBe("disconnected");
    expect(next).toBeNull();
    await s.deliver();
    expect(s.sends.map((m) => m.subject)).toEqual([
      "Your bank connection to First Example Bank needs attention",
    ]);
  });
});

describe("needsReconnect", () => {
  it("tells a broken connection from a passing problem", () => {
    const err = (props: Record<string, unknown>, message = "failed") =>
      Object.assign(new Error(message), props);
    expect(needsReconnect(err({ plaidErrorCode: "ITEM_LOGIN_REQUIRED" }))).toBe(true);
    expect(needsReconnect(err({ plaidErrorCode: "INSTITUTION_DOWN" }))).toBe(false);
    expect(needsReconnect(err({ httpStatus: 403 }))).toBe(true);
    expect(needsReconnect(err({ httpStatus: 500 }))).toBe(false);
    expect(
      needsReconnect(new Error("This bank connection has no stored credentials. Reconnect it.")),
    ).toBe(true);
    expect(needsReconnect(new Error("fetch failed"))).toBe(false);
  });
});
