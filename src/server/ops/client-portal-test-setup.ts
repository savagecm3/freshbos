/**
 * Shared set-up for the client portal tests: a test app with an email sender, two clients (Acme
 * with a contact, and Globex) with invoices, estimates, payments and credits, and a browser helper
 * with its own IP and portal cookie.
 */
import { afterEach, expect, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { resetRateLimit } from "../services/auth-store";
import { CLIENT_PORTAL_COOKIE_NAME } from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

export let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.useRealTimers();
});

// Each test uses its own client IPs, because the rate limiter is per process.
let ipCounter = 0;
export const nextIp = () => `10.9.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

export type Sent = { to: string[]; subject: string; text: string };

export async function setup(opts: { email?: boolean } = { email: true }) {
  // Work an op leaves running after its response (the Durable Object's ctx.waitUntil).
  const deferred: Array<Promise<unknown>> = [];
  const t = createTestApp({}, { defer: (task) => deferred.push(task) });
  /** Lets the work left after the response finish. */
  const flush = async () => {
    while (deferred.length) await deferred.shift();
  };
  /** While set, the email sender waits on it (a slow mail provider). */
  const gate: { hold: Promise<void> | null } = { hold: null };
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  // The per-address limit is process-wide; every test starts with a fresh allowance.
  for (const email of [
    "ap@acme.example.com",
    "sam@acme.example.com",
    "billing@globex.example.com",
    "shared@example.com",
  ])
    resetRateLimit(`portal-link-email:${email}`);
  resetRateLimit(`forgot-id:${TEST_OWNER.email}`);
  const staffCookie = t.getCookie();
  expect(staffCookie).toMatch(/^freshbos_session=/);

  const sent: Sent[] = [];
  if (opts.email !== false) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        if (gate.hold) await gate.hold;
        sent.push({ to: m.to, subject: m.subject, text: m.text });
        return { messageId: `<m${sent.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }

  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  addClient("c-acme", { organization: "Acme Inc.", email: "ap@acme.example.com" });
  addClient("c-globex", { organization: "Globex", email: "billing@globex.example.com" });
  t.db
    .insert(schema.clientContacts)
    .values({
      clientSourceId: "c-acme",
      sourceId: "ct-1",
      firstName: "Sam",
      email: "Sam@Acme.example.com",
      rawJson: {},
    })
    .run();

  const invoice = (sourceId: string, values: Partial<typeof schema.invoices.$inferInsert>) =>
    t.db
      .insert(schema.invoices)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", createDate: "2026-11-01", ...values })
      .run();
  // Acme: one sent, one paid, one draft (hidden), one deleted (hidden).
  invoice("inv-a1", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-001",
    status: "sent",
    amount: "100.00",
    paidAmount: "0",
    outstanding: "100.00",
  });
  invoice("inv-a2", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-002",
    status: "paid",
    v3Status: "paid",
    amount: "50.00",
    paidAmount: "50.00",
    outstanding: "0",
  });
  invoice("inv-a3", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-DRAFT",
    status: "draft",
    amount: "999.00",
    outstanding: "999.00",
  });
  invoice("inv-a4", {
    clientSourceId: "c-acme",
    invoiceNumber: "A-DELETED",
    status: "sent",
    amount: "777.00",
    outstanding: "777.00",
    visibilityState: 1,
  });
  // Globex.
  invoice("inv-g1", {
    clientSourceId: "c-globex",
    invoiceNumber: "G-001",
    status: "sent",
    amount: "5000.00",
    outstanding: "5000.00",
  });

  const estimate = (sourceId: string, values: Partial<typeof schema.estimates.$inferInsert>) =>
    t.db
      .insert(schema.estimates)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", createDate: "2026-10-01", ...values })
      .run();
  estimate("est-a1", {
    clientSourceId: "c-acme",
    estimateNumber: "E-A1",
    status: "sent",
    amount: "300.00",
  });
  estimate("est-a2", {
    clientSourceId: "c-acme",
    estimateNumber: "E-ADRAFT",
    status: "draft",
    amount: "1.00",
  });
  estimate("est-g1", {
    clientSourceId: "c-globex",
    estimateNumber: "E-G1",
    status: "sent",
    amount: "8000.00",
  });

  const payment = (sourceId: string, values: Partial<typeof schema.payments.$inferInsert>) =>
    t.db
      .insert(schema.payments)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", date: "2026-11-05", ...values })
      .run();
  payment("pay-a2", {
    invoiceSourceId: "inv-a2",
    clientSourceId: "c-acme",
    amount: "50.00",
    type: "Check",
  });
  payment("pay-a4", { invoiceSourceId: "inv-a4", clientSourceId: "c-acme", amount: "7.00" });
  payment("pay-g1", {
    invoiceSourceId: "inv-g1",
    clientSourceId: "c-globex",
    amount: "4000.00",
  });
  // A payment that claims the Acme client but is on a Globex invoice must not leak.
  payment("pay-mixed", {
    invoiceSourceId: "inv-g1",
    clientSourceId: "c-acme",
    amount: "123.00",
  });

  const credit = (sourceId: string, values: Partial<typeof schema.creditNotes.$inferInsert>) =>
    t.db
      .insert(schema.creditNotes)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", date: "2026-11-10", ...values })
      .run();
  credit("cr-a1", {
    clientSourceId: "c-acme",
    creditNumber: "CR-A1",
    status: "sent",
    amount: "25.00",
    remainingAmount: "20.00",
  });
  credit("cr-g1", {
    clientSourceId: "c-globex",
    creditNumber: "CR-G1",
    status: "sent",
    amount: "900.00",
    remainingAmount: "900.00",
  });

  /** A browser for the client portal: its own IP and its own cookie jar. */
  const browser = (ip = nextIp()) => {
    let cookie = "";
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const res = await t.app.request(`https://books.example.com${path}`, {
        method,
        headers: {
          "CF-Connecting-IP": ip,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get("set-cookie") ?? "";
      const m = setCookie.match(/freshbos_client_portal=([^;]*)/);
      if (m) cookie = m[1] ? `${CLIENT_PORTAL_COOKIE_NAME}=${m[1]}` : "";
      const json = (await res.json().catch(() => ({}))) as any;
      // A browser only ever sees the response; tests then let the background email go out.
      await flush();
      return { status: res.status, json, setCookie };
    };
    return {
      call,
      get cookie() {
        return cookie;
      },
      set cookie(v: string) {
        cookie = v;
      },
      /** The raw portal session token from the cookie. */
      get token() {
        return decodeURIComponent(cookie.split("=")[1] ?? "");
      },
    };
  };

  const tokensIn = (mail: Sent) =>
    [...mail.text.matchAll(/\/portal#token=([A-Za-z0-9_%-]+)/g)].map((m) =>
      decodeURIComponent(m[1]),
    );

  /** Requests a link for `email` and signs in with it. */
  const signIn = async (email: string, b = browser()) => {
    const before = sent.length;
    const req = await b.call("POST", "/api/portal/request-link", { email });
    expect(req.status, JSON.stringify(req.json)).toBe(200);
    expect(sent.length).toBe(before + 1);
    const [token] = tokensIn(sent.at(-1)!);
    const res = await b.call("POST", "/api/portal/verify", { token });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return b;
  };

  return { t, staffCookie, sent, browser, tokensIn, signIn, deferred, flush, gate };
}
