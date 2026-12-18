import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { autoBillRetriesPendingAt, runAutoBillRetriesStep } from "./autobill-retries";
import { AUTOBILL_RETRY_DELAY_MS, autoBillInvoice, getSavedCard } from "./saved-cards";

const WEBHOOK_SECRET = "whsec_test";
const STRIPE = { secretKey: "sk_test_x", webhookSecret: WEBHOOK_SECRET };
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
  configureEmailBinding(null);
});

type Call = { method: string; path: string; params: URLSearchParams; key: string | null };
type ChargeOutcome = "succeed" | "processing" | "decline";

/**
 * A stand-in for Stripe: PaymentIntents (created with the outcomes queued in `charges`, read and
 * canceled), and Checkout Sessions (read and expired).
 */
function fakeStripe(
  opts: {
    charges?: ChargeOutcome[];
    /** Status Stripe reports for an existing PaymentIntent (GET or cancel). */
    intentStatus?: Record<string, string>;
    session?: { status: string; payment_status?: string; intent?: string };
  } = {},
) {
  const calls: Call[] = [];
  const queue = [...(opts.charges ?? [])];
  const byKey = new Map<string, Response>();
  let n = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      const key = headers.get("Idempotency-Key");
      calls.push({ method, path: u.pathname, params, key });
      if (method === "POST" && u.pathname === "/v1/payment_intents") {
        // Stripe's idempotency: the same key returns the first answer.
        if (key && byKey.has(key)) return byKey.get(key)!.clone();
        n += 1;
        const outcome = queue.shift() ?? "succeed";
        const res =
          outcome === "decline"
            ? Response.json(
                {
                  error: {
                    type: "card_error",
                    code: "card_declined",
                    decline_code: "insufficient_funds",
                    message: "Your card has insufficient funds.",
                    payment_intent: { id: `pi_${n}`, status: "requires_payment_method" },
                  },
                },
                { status: 402 },
              )
            : Response.json({
                id: `pi_${n}`,
                status: outcome === "processing" ? "processing" : "succeeded",
              });
        if (key) byKey.set(key, res.clone());
        return res;
      }
      const cancel = /^\/v1\/payment_intents\/([^/]+)\/cancel$/.exec(u.pathname);
      if (method === "POST" && cancel) {
        const status = opts.intentStatus?.[cancel[1]] ?? "requires_payment_method";
        if (status === "requires_payment_method")
          return Response.json({ id: cancel[1], status: "canceled" });
        return Response.json(
          {
            error: {
              message: `You cannot cancel this PaymentIntent because it has a status of ${status}.`,
            },
          },
          { status: 400 },
        );
      }
      const pi = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && pi) {
        if (u.searchParams.getAll("expand[]").includes("latest_charge")) {
          // A Checkout payment by SEPA Direct Debit, saved for later.
          return Response.json({
            id: pi[1],
            customer: "cus_1",
            payment_method: {
              id: "pm_sepa",
              type: "sepa_debit",
              sepa_debit: { bank_code: "37040044", country: "DE", last4: "3000" },
            },
            latest_charge: {
              id: "py_1",
              payment_method_details: {
                type: "sepa_debit",
                sepa_debit: { last4: "3000", mandate: "mandate_1" },
              },
            },
          });
        }
        return Response.json({
          id: pi[1],
          status: opts.intentStatus?.[pi[1]] ?? "requires_payment_method",
        });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/checkout/sessions/")) {
        const s = opts.session ?? { status: "expired" };
        return Response.json({
          id: u.pathname.split("/").pop(),
          status: s.status,
          url: "https://checkout.stripe.com/c/x",
          amount_total: 10000,
          currency: "usd",
          payment_status: s.payment_status ?? "unpaid",
          payment_intent: s.intent ? { status: s.intent } : null,
        });
      }
      if (method === "POST" && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(u.pathname)) {
        if (opts.session) opts.session.status = "expired";
        return Response.json({ id: u.pathname.split("/")[4], status: "expired" });
      }
      if (method === "POST" && u.pathname === "/v1/checkout/sessions") {
        return Response.json({ id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    calls,
    charges: () => calls.filter((c) => c.method === "POST" && c.path === "/v1/payment_intents"),
    posts: (path: string) => calls.filter((c) => c.method === "POST" && c.path === path),
  };
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const sends: Array<{ to: string[]; subject: string; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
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
  const state = (id: string) => (invoice(id).rawJson as Record<string, any>).autobill;
  const saveMethod = (method: "card" | "us_bank_account" | "acss_debit" | "sepa_debit" = "card") =>
    t.db
      .insert(schema.clientPaymentMethods)
      .values({
        clientSourceId: client.sourceId,
        provider: "stripe",
        customerId: "cus_1",
        paymentMethodId: method === "card" ? "pm_card" : `pm_${method}`,
        methodType: method,
        brand: method === "card" ? "visa" : null,
        bankName: method === "card" ? null : "Test Bank",
        mandateId: method === "card" ? null : "mandate_1",
        last4: method === "card" ? "4242" : "6789",
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      })
      .run();
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const intentEvent = (
    type: "payment_intent.succeeded" | "payment_intent.payment_failed",
    invoiceSourceId: string,
    id: string,
    attempt: number,
    methodType = "card",
  ) => ({
    id: `evt_${type}_${id}`,
    type,
    data: {
      object: {
        id,
        amount: 10000,
        amount_received: type === "payment_intent.succeeded" ? 10000 : 0,
        currency: "usd",
        last_payment_error:
          type === "payment_intent.payment_failed"
            ? { message: "The customer's account has insufficient funds." }
            : null,
        metadata: {
          freshbos_kind: "autobill",
          invoice_source_id: invoiceSourceId,
          autobill_attempt: String(attempt),
          payment_method_type: methodType,
        },
      },
    },
  });
  const charge = (id: string) =>
    autoBillInvoice(t.db, STRIPE, id, { recordEvent: t.services.recordEvent });
  const retries = (now: Date) =>
    runAutoBillRetriesStep(
      { db: t.db, sqlite: t.sqlite, stripe: STRIPE, recordEvent: t.services.recordEvent },
      { now },
    );
  const retryRows = (id: string) =>
    t.db
      .select()
      .from(schema.autobillRetries)
      .where(eq(schema.autobillRetries.invoiceSourceId, id))
      .all();
  const payments = (id: string) =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === id && p.visibilityState !== 1);
  const events = (type: string) =>
    t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === type)
      .map((e) => e.payloadJson as Record<string, any>);
  const deliver = () => deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  return {
    t,
    client,
    sentInvoice,
    invoice,
    state,
    saveMethod,
    webhook,
    intentEvent,
    charge,
    retries,
    retryRows,
    payments,
    events,
    deliver,
    sends,
  };
}

const later = (ms: number) => new Date(Date.now() + ms);

describe("AutoPay with a saved bank account", () => {
  it("debits a SEPA account under its mandate, keeps the invoice pending while it clears, and records the payment when it settles", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["processing"] });
    s.saveMethod("sepa_debit");
    const inv = s.sentInvoice(100);

    const result = await s.charge(inv);
    expect(result).toMatchObject({
      status: "charging",
      card: "SEPA account ending 6789 (Test Bank)",
    });
    const [call] = stripe.charges();
    expect(call.params.get("payment_method_types[]")).toBe("sepa_debit");
    expect(call.params.get("mandate")).toBe("mandate_1");
    expect(call.params.get("off_session")).toBe("true");
    expect(call.params.get("metadata[payment_method_type]")).toBe("sepa_debit");

    // Days pass while the debit clears: no pay link, nothing recorded.
    expect(s.state(inv)).toMatchObject({
      status: "pending",
      method: "bank",
      paymentIntentId: "pi_1",
    });
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", inv);
    expect((await s.t.request("GET", `/api/public/invoices/${token}`)).json.data).toMatchObject({
      autoBillCharging: "SEPA account ending 6789 (Test Bank)",
    });
    expect(s.payments(inv)).toHaveLength(0);

    expect(
      (await s.webhook(s.intentEvent("payment_intent.succeeded", inv, "pi_1", 1, "sepa_debit")))
        .status,
    ).toBe(200);
    const [payment] = s.payments(inv);
    expect(payment).toMatchObject({ amount: "100.00", type: "Bank Transfer", gateway: "Stripe" });
    expect(s.state(inv).status).toBe("paid");
    await s.deliver();
    expect(s.sends.map((m) => m.subject)).toContain(
      `Acme Inc. debited your bank account for invoice ${s.invoice(inv).invoiceNumber}`,
    );
  });

  it("records an ACH debit as an ACH payment", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["processing"] });
    s.saveMethod("us_bank_account");
    const inv = s.sentInvoice(100);
    await s.charge(inv);
    expect(stripe.charges()[0].params.get("payment_method_types[]")).toBe("us_bank_account");
    await s.webhook(s.intentEvent("payment_intent.succeeded", inv, "pi_1", 1, "us_bank_account"));
    expect(s.payments(inv)[0]?.type).toBe("ACH");
  });

  it("saves the bank account a client paid with at Checkout, with its mandate", async () => {
    const s = await setup();
    fakeStripe();
    const tpl = await s.t.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: s.client.sourceId,
      frequency: "m",
      amount: "100.00",
      nextDate: "2027-02-01",
      autoBill: true,
    });
    expect(tpl.status).toBe(201);
    const inv = s.sentInvoice(100);
    const res = await s.webhook({
      id: "evt_cs_bank",
      type: "checkout.session.async_payment_succeeded",
      data: {
        object: {
          id: "cs_bank",
          payment_status: "paid",
          amount_total: 10000,
          currency: "usd",
          customer: "cus_1",
          payment_intent: "pi_checkout",
          metadata: { freshbos_kind: "invoice", invoice_source_id: inv, save_card: "1" },
        },
      },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toMatchObject({
      methodType: "sepa_debit",
      paymentMethodId: "pm_sepa",
      last4: "3000",
      mandateId: "mandate_1",
    });
    const saved = await s.t.request("GET", `/api/clients/${s.client.sourceId}/saved-card`);
    expect(saved.json.data).toMatchObject({ kind: "bank", label: "SEPA account ending 3000" });
  });

  it("asks Checkout for a PAD mandate when it saves a Canadian bank account", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.t.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: s.client.sourceId,
      frequency: "m",
      amount: "100.00",
      nextDate: "2027-02-01",
      autoBill: true,
    });
    const inv = s.sentInvoice(100);
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", inv);
    expect((await s.t.request("POST", `/api/public/invoices/${token}/pay`, {})).status).toBe(200);
    const params = stripe.posts("/v1/checkout/sessions")[0].params;
    expect(params.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
    expect(
      params.get("payment_method_options[acss_debit][mandate_options][payment_schedule]"),
    ).toBe("sporadic");
    // A client with an organization name is a business.
    expect(
      params.get("payment_method_options[acss_debit][mandate_options][transaction_type]"),
    ).toBe("business");

    // An individual (a person's name, no organization) signs a personal mandate.
    s.t.db
      .update(schema.clients)
      .set({ organization: "", firstName: "Sam", lastName: "Lee" })
      .where(eq(schema.clients.sourceId, s.client.sourceId))
      .run();
    const inv2 = s.sentInvoice(80);
    const token2 = getOrCreatePublicToken(s.t.sqlite, "invoice", inv2);
    expect((await s.t.request("POST", `/api/public/invoices/${token2}/pay`, {})).status).toBe(200);
    const personal = stripe.posts("/v1/checkout/sessions").at(-1)!.params;
    expect(
      personal.get("payment_method_options[acss_debit][mandate_options][transaction_type]"),
    ).toBe("personal");
  });

  it("forgets the bank account when the client revokes its mandate", async () => {
    const s = await setup();
    fakeStripe();
    s.saveMethod("acss_debit");
    const ignored = await s.webhook({
      id: "evt_m_1",
      type: "mandate.updated",
      data: { object: { id: "mandate_1", status: "active" } },
    });
    expect(ignored.status).toBe(200);
    expect(getSavedCard(s.t.db, s.client.sourceId)).not.toBeNull();
    await s.webhook({
      id: "evt_m_2",
      type: "mandate.updated",
      data: { object: { id: "mandate_1", status: "inactive" } },
    });
    expect(getSavedCard(s.t.db, s.client.sourceId)).toBeNull();
    expect(s.events("clients.card_removed")).toEqual([
      expect.objectContaining({ reason: "mandate_inactive" }),
    ]);
  });
});

describe("retrying failed automatic charges", () => {
  it("retries a bank debit that failed days later once, 24 hours on, and emails the client", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["processing", "processing"] });
    s.saveMethod("us_bank_account");
    const inv = s.sentInvoice(100);
    await s.charge(inv);

    const failed = s.intentEvent(
      "payment_intent.payment_failed",
      inv,
      "pi_1",
      1,
      "us_bank_account",
    );
    expect((await s.webhook(failed)).status).toBe(200);
    expect((await s.webhook(failed)).status).toBe(200);
    expect(s.state(inv)).toMatchObject({ status: "retrying", attempt: 1 });
    const [row] = s.retryRows(inv);
    expect(row).toMatchObject({ attempt: 2, status: "scheduled", trigger: "schedule" });
    const due = Date.parse(row.dueAt) - Date.now();
    expect(due).toBeGreaterThan(AUTOBILL_RETRY_DELAY_MS - 60_000);
    expect(due).toBeLessThanOrEqual(AUTOBILL_RETRY_DELAY_MS);
    expect(autoBillRetriesPendingAt(s.t.db)).toBe(Date.parse(row.dueAt));
    // The client can still pay by link while the retry waits.
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", inv);
    expect((await s.t.request("GET", `/api/public/invoices/${token}`)).json.data).toMatchObject({
      checkoutEnabled: true,
      autoBillCharging: null,
    });
    await s.deliver();
    expect(s.sends.map((m) => m.subject)).toEqual(["Failed Payment to Acme Inc."]);

    // Not due yet: nothing happens.
    await s.retries(later(60_000));
    expect(stripe.charges()).toHaveLength(1);

    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    const charges = stripe.charges();
    expect(charges).toHaveLength(2);
    expect(charges[1].key).toBe(`freshbos-autobill-${inv}-attempt-2`);
    expect(charges[1].params.get("metadata[autobill_attempt]")).toBe("2");
    // The failed PaymentIntent was canceled first, so it can never be paid alongside.
    expect(stripe.posts("/v1/payment_intents/pi_1/cancel")).toHaveLength(1);
    expect(s.state(inv)).toMatchObject({ status: "pending", attempt: 2, paymentIntentId: "pi_2" });
    expect(s.retryRows(inv)[0].status).toBe("done");

    // Running the step again charges nothing.
    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 5000));
    expect(stripe.charges()).toHaveLength(2);

    await s.webhook(s.intentEvent("payment_intent.succeeded", inv, "pi_2", 2, "us_bank_account"));
    expect(s.payments(inv)).toHaveLength(1);
    expect(s.state(inv).status).toBe("paid");
  });

  it("declines the invoice when the retry fails too, and tells the owner and the client", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["decline", "decline"] });
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    expect(await s.charge(inv)).toMatchObject({ status: "failed", retrying: true });
    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    expect(stripe.charges()).toHaveLength(2);
    expect(s.state(inv)).toMatchObject({ status: "failed", attempt: 2 });
    expect(s.retryRows(inv).filter((r) => r.status === "scheduled")).toHaveLength(0);
    expect(autoBillRetriesPendingAt(s.t.db)).toBeNull();
    await s.deliver();
    const subjects = s.sends.map((m) => m.subject);
    expect(subjects.filter((x) => x === "Failed Payment to Acme Inc.")).toHaveLength(2);
    expect(subjects.some((x) => x.startsWith("Globex has had an unsuccessful payment"))).toBe(true);
  });

  it("sends the failed-payment email in the client's language, or as the business wrote it", async () => {
    const s = await setup();
    fakeStripe({ charges: ["decline", "decline"] });
    s.saveMethod("card");
    s.t.db
      .update(schema.clients)
      .set({ language: "fr" })
      .where(eq(schema.clients.sourceId, s.client.sourceId))
      .run();
    await s.charge(s.sentInvoice(100));
    await s.deliver();
    expect(s.sends.at(-1)!.subject).toBe("Échec du paiement à Acme Inc.");
    expect(s.sends.at(-1)!.text).toContain("Visa se terminant par 4242");
    expect(s.sends.at(-1)!.text).toContain("Nous essaierons à nouveau");
    expect(s.sends.at(-1)!.text).toContain("Motif : Your card has insufficient funds.");

    // A customised "Failed automatic payment" template is sent as written, with its merge fields.
    const saved = await s.t.request("PUT", "/api/settings/emails", {
      templates: {
        payment_failed: {
          subject: "Payment problem on {{invoice_number}}",
          body: "{{client_name}}: {{payment_method}} failed ({{reason}}). {{next_step}}",
        },
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const other = s.sentInvoice(50);
    await s.charge(other);
    await s.deliver();
    const custom = s.sends.at(-1)!;
    expect(custom.subject).toBe(`Payment problem on ${s.invoice(other).invoiceNumber}`);
    expect(custom.text).toContain(
      "Globex: Visa se terminant par 4242 failed (Your card has insufficient funds.).",
    );
    expect(custom.text).toContain("Nous essaierons à nouveau");
  });

  it("doesn't retry when the bank needs the client to confirm the payment", async () => {
    const s = await setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            error: {
              code: "authentication_required",
              decline_code: "authentication_required",
              message: "This payment requires authentication.",
              payment_intent: { id: "pi_sca" },
            },
          },
          { status: 402 },
        ),
      ),
    );
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    expect(await s.charge(inv)).toMatchObject({ status: "failed", retrying: false });
    expect(s.retryRows(inv)).toHaveLength(0);
    expect(s.state(inv).status).toBe("failed");
  });

  it("never charges a retry when the invoice was paid meanwhile", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["decline"] });
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    await s.charge(inv);
    const paid = await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 100,
      date: "2027-01-05",
      type: "Check",
    });
    expect(paid.status).toBe(201);
    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    expect(stripe.charges()).toHaveLength(1);
    expect(s.retryRows(inv)[0]).toMatchObject({
      status: "skipped",
      detail: "The invoice is paid.",
    });
  });

  it("never charges a retry when the earlier charge turned out to go through", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["decline"], intentStatus: { pi_1: "processing" } });
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    await s.charge(inv);
    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    expect(stripe.charges()).toHaveLength(1);
    expect(s.state(inv)).toMatchObject({ status: "pending", paymentIntentId: "pi_1" });
  });

  it("closes a Checkout the client left open before retrying, and stops when the client already paid", async () => {
    const s = await setup();
    const session = { status: "open" };
    const stripe = fakeStripe({ charges: ["decline", "succeed"], session });
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    await s.charge(inv);
    const raw = s.invoice(inv).rawJson as Record<string, unknown>;
    s.t.db
      .update(schema.invoices)
      .set({ rawJson: { ...raw, stripe_checkout: { id: "cs_open" } } })
      .where(eq(schema.invoices.sourceId, inv))
      .run();
    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    expect(stripe.posts("/v1/checkout/sessions/cs_open/expire")).toHaveLength(1);
    expect(stripe.charges()).toHaveLength(2);

    // Another invoice whose client completed a (still clearing) Checkout: no retry charge.
    const s2 = await setup();
    const stripe2 = fakeStripe({
      charges: ["decline"],
      session: { status: "complete", payment_status: "unpaid", intent: "processing" },
    });
    s2.saveMethod("card");
    const inv2 = s2.sentInvoice(100);
    await s2.charge(inv2);
    const raw2 = s2.invoice(inv2).rawJson as Record<string, unknown>;
    s2.t.db
      .update(schema.invoices)
      .set({ rawJson: { ...raw2, stripe_checkout: { id: "cs_done" } } })
      .where(eq(schema.invoices.sourceId, inv2))
      .run();
    await s2.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    expect(stripe2.charges()).toHaveLength(1);
    expect(s2.retryRows(inv2)[0].status).toBe("skipped");
  });

  it("lets an owner retry a declined payment by hand, once at a time", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["decline", "decline", "succeed"] });
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    await s.charge(inv);
    await s.retries(later(AUTOBILL_RETRY_DELAY_MS + 1000));
    expect(s.state(inv).status).toBe("failed");

    const info = await s.t.request("GET", `/api/invoices/${inv}/autopay`);
    expect(info.json.data).toMatchObject({ status: "failed", canRetry: true, attempt: 2 });

    const retried = await s.t.request("POST", `/api/invoices/${inv}/autopay`, {});
    expect(retried.status, JSON.stringify(retried.json)).toBe(200);
    expect(retried.json.data).toMatchObject({ status: "pending", attempt: 3 });
    expect(stripe.charges()).toHaveLength(3);
    expect(stripe.charges()[2].key).toBe(`freshbos-autobill-${inv}-attempt-3`);
    // Pending now: nothing to retry.
    expect((await s.t.request("POST", `/api/invoices/${inv}/autopay`, {})).status).toBe(409);
    expect(stripe.charges()).toHaveLength(3);
  });

  it("is for owners and admins only", async () => {
    const s = await setup();
    const stripe = fakeStripe({ charges: ["decline"] });
    s.saveMethod("card");
    const inv = s.sentInvoice(100);
    await s.charge(inv);
    const invited = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Manager",
      email: "manager@example.com",
      role: "manager",
    });
    expect(invited.status).toBe(201);
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    expect(
      (
        await s.t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    expect((await s.t.request("POST", `/api/invoices/${inv}/autopay`, {})).status).toBe(403);
    expect(stripe.charges()).toHaveLength(1);
  });
});
