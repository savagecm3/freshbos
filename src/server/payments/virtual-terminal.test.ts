import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { getSavedCard } from "./saved-cards";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type Call = { method: string; path: string; params: URLSearchParams; key: string | null };

/** Stripe for Charge card: customers, PaymentIntents (made here, confirmed in the browser), reads. */
function fakeStripe() {
  const calls: Call[] = [];
  const intents = new Map<string, Record<string, any>>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      calls.push({ method, path: u.pathname, params, key: headers.get("Idempotency-Key") });
      if (method === "POST" && u.pathname === "/v1/customers")
        return Response.json({ id: "cus_new" });
      if (method === "POST" && u.pathname === "/v1/payment_intents") {
        const id = `pi_vt${intents.size + 1}`;
        const metadata: Record<string, string> = {};
        for (const [k, v] of params) {
          const m = /^metadata\[(.+)\]$/.exec(k);
          if (m) metadata[m[1]] = v;
        }
        intents.set(id, {
          id,
          object: "payment_intent",
          amount: Number(params.get("amount")),
          currency: params.get("currency"),
          customer: params.get("customer"),
          status: "requires_payment_method",
          metadata,
        });
        return Response.json({ ...intents.get(id), client_secret: `${id}_secret_x` });
      }
      const get = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && get) {
        const pi = intents.get(get[1]);
        if (!pi) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json({
          ...pi,
          amount_received: pi.status === "succeeded" ? pi.amount : 0,
          payment_method: {
            id: "pm_vt",
            type: "card",
            card: { brand: "mastercard", last4: "4444", exp_month: 9, exp_year: 2031 },
          },
          latest_charge: { id: "ch_vt", payment_method_details: { type: "card", card: {} } },
        });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    calls,
    intents,
    /** What Stripe.js does in the browser when staff press Charge. */
    confirmInBrowser: (id: string) => {
      intents.get(id)!.status = "succeeded";
    },
    posts: (path: string) => calls.filter((c) => c.method === "POST" && c.path === path),
  };
}

async function setup(opts: { publishableKey?: boolean } = {}) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", {
    stripe: true,
    ...(opts.publishableKey === false ? {} : { stripePublishableKey: "pk_test_abc123" }),
  });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const inv = String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2027-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
      }) as Record<string, unknown>
    ).sourceId,
  );
  const payments = () =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === inv && p.visibilityState !== 1);
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const path = `/api/invoices/${inv}/charge`;
  return { t, client, inv, payments, webhook, path };
}

describe("Charge card (virtual terminal)", () => {
  it("makes a card PaymentIntent for the browser to confirm, then records the payment once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const info = await s.t.request("GET", s.path);
    expect(info.json.data).toMatchObject({
      available: true,
      publishableKey: "pk_test_abc123",
      outstanding: "100.00",
      currencyCode: "USD",
    });

    const started = await s.t.request("POST", s.path, {
      amount: "60.00",
      requestId: "req-abcdefgh",
    });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    expect(started.json.data).toMatchObject({
      paymentIntentId: "pi_vt1",
      clientSecret: "pi_vt1_secret_x",
      publishableKey: "pk_test_abc123",
    });
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("amount")).toBe("6000");
    expect(create.params.get("payment_method_types[]")).toBe("card");
    expect(create.params.get("setup_future_usage")).toBeNull();
    expect(create.params.get("metadata[freshbos_kind]")).toBe("virtual_terminal");
    // No card details ever pass through Freshbos.
    for (const c of stripe.calls) expect([...c.params.keys()].join()).not.toMatch(/card\[|number/);
    expect(create.key).toBe(`freshbos-vt-${s.inv}-req-abcdefgh-6000-0`);
    // The same form submitted again gets the same PaymentIntent (the idempotency key).
    await s.t.request("POST", s.path, { amount: "60.00", requestId: "req-abcdefgh" });
    expect(stripe.posts("/v1/payment_intents")[1].key).toBe(create.key);

    // Not confirmed yet: nothing is recorded.
    const early = await s.t.request("POST", `${s.path}/confirm`, { paymentIntentId: "pi_vt1" });
    expect(early.json, JSON.stringify(early.json)).toMatchObject({ recorded: false });
    expect(s.payments()).toHaveLength(0);

    stripe.confirmInBrowser("pi_vt1");
    const confirmed = await s.t.request("POST", `${s.path}/confirm`, { paymentIntentId: "pi_vt1" });
    expect(confirmed.json).toMatchObject({ status: "succeeded", recorded: true });
    expect(s.payments()).toEqual([
      expect.objectContaining({ amount: "60.00", type: "Credit Card", gateway: "Stripe" }),
    ]);

    // Stripe's webhook for the same charge records nothing new.
    const hook = await s.webhook({
      id: "evt_vt1",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get("pi_vt1"), amount_received: 6000 } },
    });
    expect(hook.status).toBe(200);
    expect(s.payments()).toHaveLength(1);
  });

  it("saves the card for AutoPay when asked, on a new Stripe customer", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const started = await s.t.request("POST", s.path, {
      saveCard: true,
      requestId: "req-savecard",
    });
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    const [customer] = stripe.posts("/v1/customers");
    expect(customer.key).toBe(`freshbos-customer-${s.client.sourceId}`);
    const [create] = stripe.posts("/v1/payment_intents");
    expect(create.params.get("customer")).toBe("cus_new");
    expect(create.params.get("setup_future_usage")).toBe("off_session");
    expect(create.params.get("amount")).toBe("10000");

    stripe.confirmInBrowser("pi_vt1");
    // Recorded from the webhook this time.
    const hook = await s.webhook({
      id: "evt_vt2",
      type: "payment_intent.succeeded",
      data: { object: { ...stripe.intents.get("pi_vt1"), amount_received: 10000 } },
    });
    expect(hook.status).toBe(200);
    expect(s.payments()).toHaveLength(1);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toMatchObject({
      customerId: "cus_new",
      paymentMethodId: "pm_vt",
      methodType: "card",
      last4: "4444",
    });
  });

  it("refuses more than is due, and needs the publishable key", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.t.request("POST", s.path, { amount: "150.00", requestId: "req-toomuch" });
    expect(res.status).toBe(400);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);

    const s2 = await setup({ publishableKey: false });
    const info = await s2.t.request("GET", s2.path);
    expect(info.json.data).toMatchObject({ available: false });
    expect(info.json.data.reason).toContain("publishable key");
    expect((await s2.t.request("POST", s2.path, { requestId: "req-nokey12" })).status).toBe(409);
  });

  it("is for owners and admins only", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invited = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Manager",
      email: "manager@example.com",
      role: "manager",
    });
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    await s.t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect((await s.t.request("POST", s.path, { requestId: "req-manager1" })).status).toBe(403);
    expect((await s.t.request("GET", s.path)).status).toBe(403);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);
  });
});
