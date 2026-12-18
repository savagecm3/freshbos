import { eq } from "drizzle-orm";
import { runReport } from "../repositories/reports";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { clearPayPalTokens } from "../paypal";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  completeReconciliation,
  matchBankTransaction,
  setCleared,
  startReconciliation,
} from "../services/reconciliation-service";
import { readSettings, writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
  clearPayPalTokens();
});

type Call = { method: string; path: string; body: string; requestId: string | null; auth: string };

/** A stand-in for PayPal's REST API: OAuth, Orders v2, capture refunds and webhook verification. */
function fakePayPal(opts: { captureStatus?: "COMPLETED" | "PENDING" } = {}) {
  const calls: Call[] = [];
  const orders = new Map<string, Record<string, any>>();
  let n = 0;
  const orderJson = (o: Record<string, any>) => ({
    id: o.id,
    status: o.status,
    links: [
      { rel: "payer-action", href: `https://www.sandbox.paypal.com/checkoutnow?token=${o.id}` },
    ],
    purchase_units: [
      {
        custom_id: o.customId,
        amount: o.amount,
        payments: {
          captures: o.captures,
          refunds: o.refunds,
        },
      },
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? "");
      calls.push({
        method,
        path: u.pathname,
        body,
        requestId: headers.get("PayPal-Request-Id"),
        auth: headers.get("Authorization") ?? "",
      });
      expect(u.hostname).toBe("api-m.sandbox.paypal.com");
      if (u.pathname === "/v1/oauth2/token")
        return Response.json({ access_token: "A21_test", expires_in: 32400 });
      if (method === "POST" && u.pathname === "/v2/checkout/orders") {
        n += 1;
        const req = JSON.parse(body);
        const unit = req.purchase_units[0];
        const o = {
          id: `ORDER${n}`,
          status: "PAYER_ACTION_REQUIRED",
          customId: unit.custom_id,
          amount: unit.amount,
          captures: [] as any[],
          refunds: [] as any[],
        };
        orders.set(o.id, o);
        return Response.json(orderJson(o), { status: 201 });
      }
      const cap = /^\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(u.pathname);
      if (method === "POST" && cap) {
        const o = orders.get(cap[1])!;
        if (o.status === "COMPLETED")
          return Response.json(
            { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] },
            { status: 422 },
          );
        o.status = "COMPLETED";
        o.captures = [
          {
            id: `CAP${cap[1]}`,
            status: opts.captureStatus ?? "COMPLETED",
            amount: o.amount,
            custom_id: o.customId,
            seller_receivable_breakdown: {
              gross_amount: o.amount,
              paypal_fee: { currency_code: o.amount.currency_code, value: "3.20" },
              net_amount: {
                currency_code: o.amount.currency_code,
                value: (Number(o.amount.value) - 3.2).toFixed(2),
              },
            },
          },
        ];
        return Response.json(orderJson(o), { status: 201 });
      }
      const get = /^\/v2\/checkout\/orders\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && get) return Response.json(orderJson(orders.get(get[1])!));
      const ref = /^\/v2\/payments\/captures\/([^/]+)\/refund$/.exec(u.pathname);
      if (method === "POST" && ref) {
        const order = [...orders.values()].find((o) => o.captures[0]?.id === ref[1])!;
        const refund = {
          id: `REF${order.refunds.length + 1}`,
          status: "COMPLETED",
          amount: JSON.parse(body).amount,
          create_time: "2027-01-05T10:00:00Z",
          links: [
            { rel: "up", href: `https://api.sandbox.paypal.com/v2/payments/captures/${ref[1]}` },
          ],
        };
        order.refunds.push(refund);
        return Response.json(refund, { status: 201 });
      }
      if (u.pathname === "/v1/notifications/verify-webhook-signature") {
        const req = JSON.parse(body);
        return Response.json({
          verification_status:
            req.transmission_sig === "good" && req.webhook_id === "WH-1" ? "SUCCESS" : "FAILURE",
        });
      }
      return Response.json({ message: "Unexpected request" }, { status: 400 });
    }),
  );
  return {
    calls,
    orders,
    posts: (path: string | RegExp) =>
      calls.filter(
        (c) =>
          c.method === "POST" && (typeof path === "string" ? c.path === path : path.test(c.path)),
      ),
  };
}

async function setup(opts: { stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe ? { stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" } : {},
  );
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  // Through the settings API, as the owner saves them.
  const saved = await t.request("PUT", "/api/settings/payments", {
    stripe: Boolean(opts.stripe),
    paypal: true,
    paypalClientId: "client-id",
    paypalClientSecret: "client-secret",
    paypalWebhookId: "WH-1",
    paypalSandbox: true,
  });
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const sentInvoice = (amount = 100) =>
    String(
      (
        createTypedResource(t.db, "invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
        }) as Record<string, unknown>
      ).sourceId,
    );
  const invoice = (id: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;
  const payments = (id: string) =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === id && p.visibilityState !== 1);
  const portal = (id: string) => {
    const token = getOrCreatePublicToken(t.sqlite, "invoice", id);
    return {
      token,
      get: () => t.request("GET", `/api/public/invoices/${token}`),
      pay: (body: Record<string, unknown> = {}) =>
        t.request("POST", `/api/public/invoices/${token}/paypal`, body),
      capture: (orderId: string) =>
        t.request("POST", `/api/public/invoices/${token}/paypal-capture`, { orderId }),
    };
  };
  const webhook = (event: Record<string, unknown>, sig = "good") =>
    t.request("POST", "/api/webhooks/paypal", event, {
      "PAYPAL-TRANSMISSION-ID": "tx-1",
      "PAYPAL-TRANSMISSION-TIME": "2027-01-05T10:00:00Z",
      "PAYPAL-TRANSMISSION-SIG": sig,
      "PAYPAL-CERT-URL": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
      "PAYPAL-AUTH-ALGO": "SHA256withRSA",
    });
  return { t, client, sentInvoice, invoice, payments, portal, webhook };
}

describe("PayPal", () => {
  it("keeps the PayPal secret write-only and encrypted like the Stripe key", async () => {
    const s = await setup();
    fakePayPal();
    const settings = await s.t.request("GET", "/api/settings");
    expect(settings.json.payments).toMatchObject({
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "",
      paypalClientSecretSet: true,
      paypalWebhookId: "WH-1",
      paypalConfigured: true,
    });
    expect(JSON.stringify(settings.json)).not.toContain("client-secret");
    expect((readSettings(s.t.db) as Record<string, any>).payments.paypalClientSecret).toBe(
      "client-secret",
    );
  });

  it("lets the client choose PayPal, captures the approved order once, and records the payment", async () => {
    const s = await setup({ stripe: true });
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.get()).json.data.onlinePayment).toMatchObject({
      available: true,
      providers: ["stripe", "paypal"],
    });

    const started = await p.pay();
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    expect(started.json.url).toBe("https://www.sandbox.paypal.com/checkoutnow?token=ORDER1");
    const [create] = paypal.posts("/v2/checkout/orders");
    expect(create.requestId).toMatch(/^freshbos-paypal-order-/);
    const order = JSON.parse(create.body);
    expect(order.intent).toBe("CAPTURE");
    expect(order.purchase_units[0]).toMatchObject({
      custom_id: inv,
      amount: { currency_code: "USD", value: "100.00" },
    });
    expect(order.payment_source.paypal.experience_context.return_url).toContain(
      `/view/invoice/${p.token}?paypal=return`,
    );

    // Back from PayPal: captured and recorded.
    const captured = await p.capture("ORDER1");
    expect(captured.status, JSON.stringify(captured.json)).toBe(200);
    expect(captured.json).toMatchObject({ status: "paid", recorded: 1 });
    const [payment] = s.payments(inv);
    expect(payment).toMatchObject({ amount: "100.00", type: "PayPal", gateway: "PayPal" });
    const orderRow = s.t.db
      .select()
      .from(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.chargeId, "CAPORDER1"))
      .get();
    expect(orderRow).toMatchObject({ gateway: "PayPal", feeAmount: "3.20", netAmount: "96.80" });

    // The page is reloaded, and PayPal's webhooks arrive too: nothing is recorded twice.
    expect((await p.capture("ORDER1")).status).toBe(200);
    const completed = await s.webhook({
      id: "WH-EVT-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "100.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(completed.status).toBe(200);
    expect(completed.json).toMatchObject({ duplicate: true });
    expect(s.payments(inv)).toHaveLength(1);
    expect(paypal.posts(/\/capture$/)).toHaveLength(2);
  });

  it("records a tip as Other Income and the rest against the invoice", async () => {
    const s = await setup();
    fakePayPal();
    writeSettingsSection(s.t.db, "payment-options", { allowTips: true });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.pay({ tipAmount: "15.00" })).status).toBe(200);
    expect((await p.capture("ORDER1")).status).toBe(200);
    expect(s.payments(inv)[0].amount).toBe("100.00");
    const tips = s.t.db.select().from(schema.otherIncomes).all();
    expect(tips).toHaveLength(1);
    expect(tips[0]).toMatchObject({ amount: "15.00" });
    // The audit trail (#171): the tip, the payment and the invoice's new balance, made by PayPal.
    const audits = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type.startsWith("audit."));
    expect(audits.map((e) => e.type).sort()).toEqual([
      "audit.invoices.update",
      "audit.otherIncomes.create",
      "audit.payments.create",
    ]);
    expect(audits.every((e) => (e.payloadJson as { actor: string }).actor === "PayPal")).toBe(true);
    const report = runReport(s.t.db, "audit-log", {}).rows.filter((r) =>
      String(r.cells[0]).startsWith("audit."),
    );
    expect(report.map((r) => r.cells[2])).toEqual(["PayPal", "PayPal", "PayPal"]);
  });

  it("never captures an order that was replaced, or one for an invoice that's been paid", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.pay(); // a second tab: ORDER2 is now the one to pay
    expect((await p.capture("ORDER1")).json).toMatchObject({ code: "stale_order" });
    expect(paypal.posts(/\/capture$/)).toHaveLength(0);

    await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 100,
      date: "2027-01-05",
      type: "Check",
    });
    const res = await p.capture("ORDER2");
    expect(res.status).toBe(409);
    expect(paypal.posts(/\/capture$/)).toHaveLength(0);
    // An order for another invoice can't be captured through this one.
    const other = s.portal(s.sentInvoice(50));
    expect((await other.capture("ORDER2")).status).toBe(404);
  });

  it("waits for a pending capture and records it when PayPal completes it", async () => {
    const s = await setup();
    fakePayPal({ captureStatus: "PENDING" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    expect((await p.capture("ORDER1")).json).toMatchObject({ status: "pending", recorded: 0 });
    expect(s.payments(inv)).toHaveLength(0);
    const res = await s.webhook({
      id: "WH-EVT-2",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "100.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(res.status).toBe(200);
    expect(s.payments(inv)).toHaveLength(1);
  });

  it("verifies webhooks with PayPal, passing the body through untouched, and captures approved orders", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    const approved = {
      id: "WH-EVT-3",
      event_type: "CHECKOUT.ORDER.APPROVED",
      resource: { id: "ORDER1", status: "APPROVED", purchase_units: [{ custom_id: inv }] },
    };
    expect((await s.webhook(approved, "forged")).status).toBe(400);
    expect(s.payments(inv)).toHaveLength(0);

    expect((await s.webhook(approved)).status).toBe(200);
    expect(s.payments(inv)).toHaveLength(1);
    const verify = paypal.posts("/v1/notifications/verify-webhook-signature").at(-1)!;
    expect(verify.body).toContain(`"webhook_event":${JSON.stringify(approved)}`);
    expect(JSON.parse(verify.body)).toMatchObject({
      webhook_id: "WH-1",
      transmission_id: "tx-1",
      auth_algo: "SHA256withRSA",
    });
    // A certificate URL that isn't PayPal's is refused without asking.
    const before = paypal.posts("/v1/notifications/verify-webhook-signature").length;
    const res = await s.t.request("POST", "/api/webhooks/paypal", approved, {
      "PAYPAL-TRANSMISSION-ID": "tx-1",
      "PAYPAL-TRANSMISSION-TIME": "2027-01-05T10:00:00Z",
      "PAYPAL-TRANSMISSION-SIG": "good",
      "PAYPAL-CERT-URL": "https://evil.example.com/cert",
      "PAYPAL-AUTH-ALGO": "SHA256withRSA",
    });
    expect(res.status).toBe(400);
    expect(paypal.posts("/v1/notifications/verify-webhook-signature")).toHaveLength(before);
  });

  it("refunds a PayPal payment from Freshbos and syncs a refund made in PayPal", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.capture("ORDER1");
    const payment = s.payments(inv)[0];
    const path = `/api/payments/${payment.sourceId}/refund`;

    const info = await s.t.request("GET", path);
    expect(info.status, JSON.stringify(info.json)).toBe(200);
    expect(info.json).toMatchObject({ gateway: "PayPal", data: { refundable: "100.00" } });

    const refunded = await s.t.request("POST", path, {
      amount: "30.00",
      requestId: "req-12345678",
    });
    expect(refunded.status, JSON.stringify(refunded.json)).toBe(200);
    const [call] = paypal.posts("/v2/payments/captures/CAPORDER1/refund");
    expect(call.requestId).toMatch(/^freshbos-refund-/);
    expect(JSON.parse(call.body)).toMatchObject({
      amount: { value: "30.00", currency_code: "USD" },
    });
    expect(s.payments(inv)[0].amount).toBe("70.00");

    // A refund made in PayPal's dashboard arrives by webhook.
    paypal.orders.get("ORDER1")!.refunds.push({
      id: "REF-DASH",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "20.00" },
      links: [{ rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" }],
    });
    const hook = await s.webhook({
      id: "WH-EVT-4",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "REF-DASH",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "20.00" },
        links: [
          { rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" },
        ],
      },
    });
    expect(hook.status).toBe(200);
    expect(s.payments(inv)[0].amount).toBe("50.00");
    // The audit trail (#171): each refund lowered the payment, through PayPal.
    const paymentChanges = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "audit.payments.update")
      .map((e) => e.payloadJson as { actor: string; audit: { changes: unknown[] } });
    expect(paymentChanges.map((e) => e.actor)).toEqual(["PayPal", "PayPal"]);
    expect(paymentChanges.map((e) => e.audit.changes)).toEqual([
      [{ field: "amount", from: "100.00", to: "70.00" }],
      [{ field: "amount", from: "70.00", to: "50.00" }],
    ]);
    // Delivered twice: counted once.
    await s.webhook({
      id: "WH-EVT-4",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "REF-DASH",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "20.00" },
        links: [
          { rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" },
        ],
      },
    });
    expect(s.payments(inv)[0].amount).toBe("50.00");
  });

  it("won't refund a PayPal payment in a finished bank reconciliation", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.capture("ORDER1");
    const pay = s.payments(inv)[0];
    s.t.db
      .insert(schema.bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    s.t.db
      .insert(schema.bankTransactions)
      .values({
        sourceId: "tx-1",
        bankConnectionSourceId: "acct-1",
        date: pay.date,
        amount: "-100.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    matchBankTransaction(s.t.db, "tx-1", { type: "payment", sourceId: pay.sourceId });
    const rec = startReconciliation(
      s.t.db,
      {
        bankConnectionSourceId: "acct-1",
        statementEndDate: pay.date!,
        openingBalance: "0",
        endingBalance: "100.00",
      },
      null,
    );
    setCleared(s.t.db, rec.reconciliation.sourceId, ["tx-1"], true);
    completeReconciliation(s.t.db, rec.reconciliation.sourceId, null);
    const res = await s.t.request("POST", `/api/payments/${pay.sourceId}/refund`, {
      amount: "30.00",
    });
    expect(res.status).toBe(409);
    expect(paypal.posts(/\/refund$/)).toHaveLength(0);
    expect(s.payments(inv)[0].amount).toBe("100.00");
  });

  it("isn't offered until PayPal has its webhook ID", async () => {
    const s = await setup();
    fakePayPal();
    writeSettingsSection(s.t.db, "payments", { paypalWebhookId: "" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.get()).json.data.onlinePayment).toMatchObject({ available: false });
    expect((await p.pay()).status).toBe(501);
  });
});
