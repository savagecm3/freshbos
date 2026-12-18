import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import {
  completeReconciliation,
  matchBankTransaction,
  setCleared,
  startReconciliation,
  undoReconciliation,
} from "../services/reconciliation-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type StripeRefundObj = {
  id: string;
  object: "refund";
  amount: number;
  currency: string;
  payment_intent: string;
  status: string;
  reason: string | null;
  created: number;
};

/** A stand-in for Stripe's Refunds API, with idempotency keys. */
function fakeStripe(opts: { refundStatus?: string; loseFirstResponse?: boolean } = {}) {
  const refunds: StripeRefundObj[] = [];
  const byKey = new Map<string, StripeRefundObj>();
  const posts: Array<{ params: URLSearchParams; idempotencyKey: string | null }> = [];
  let lost = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      if (method === "POST" && u.pathname === "/v1/refunds") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const key = headers.get("Idempotency-Key");
        posts.push({ params, idempotencyKey: key });
        let refund = key ? byKey.get(key) : undefined;
        if (!refund) {
          refund = {
            id: `re_${refunds.length + 1}`,
            object: "refund",
            amount: Number(params.get("amount")),
            currency: "usd",
            payment_intent: String(params.get("payment_intent")),
            status: opts.refundStatus ?? "succeeded",
            reason: params.get("reason"),
            created: 1_800_000_000,
          };
          refunds.push(refund);
          if (key) byKey.set(key, refund);
        }
        if (opts.loseFirstResponse && !lost) {
          lost = true;
          throw new TypeError("fetch failed");
        }
        return Response.json(refund);
      }
      if (method === "GET" && u.pathname === "/v1/refunds") {
        const pi = u.searchParams.get("payment_intent");
        return Response.json({
          object: "list",
          has_more: false,
          data: refunds.filter((r) => r.payment_intent === pi).reverse(),
        });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    refunds,
    posts,
    /** A refund made in the Stripe dashboard. */
    dashboardRefund(amount: number, status = "succeeded") {
      const refund: StripeRefundObj = {
        id: `re_dash_${refunds.length + 1}`,
        object: "refund",
        amount,
        currency: "usd",
        payment_intent: "pi_1",
        status,
        reason: null,
        created: 1_800_000_000,
      };
      refunds.push(refund);
      return refund;
    },
  };
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  const inv = createTypedResource(t.db, "invoices", {
    clientSourceId: client.sourceId,
    status: "sent",
    createDate: "2027-01-01",
    dueDate: "2099-01-31",
    lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
  }) as Record<string, unknown>;
  const invoiceSourceId = String(inv.sourceId);

  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  // The client pays the invoice through Stripe Checkout.
  const paid = await webhook({
    id: "evt_paid",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        amount_total: 10000,
        currency: "usd",
        payment_intent: "pi_1",
        metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceSourceId },
      },
    },
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  const payment = () =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;
  const invoice = () =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, invoiceSourceId)).get()!;
  const order = () =>
    t.db
      .select()
      .from(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.chargeId, "pi_1"))
      .get()!;
  const refundPath = `/api/payments/${payment().sourceId}/refund`;
  const refund = (body: Record<string, unknown>) => t.request("POST", refundPath, body);
  const chargeRefunded = (id: string) =>
    webhook({
      id,
      type: "charge.refunded",
      data: { object: { id: "ch_1", object: "charge", payment_intent: "pi_1" } },
    });
  return {
    t,
    client,
    invoiceSourceId,
    webhook,
    payment,
    invoice,
    order,
    refund,
    refundPath,
    chargeRefunded,
  };
}

describe("refunding a Stripe payment", () => {
  it("won't lower a payment in a finished bank reconciliation, from the app or a webhook", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const pay = s.payment();
    // The deposit is matched to the payment and its statement period is reconciled.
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
    const recId = rec.reconciliation.sourceId;
    setCleared(s.t.db, recId, ["tx-1"], true);
    completeReconciliation(s.t.db, recId, null);

    // From the app: refused before any money moves.
    const res = await s.refund({ amount: "30.00" });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe(
      "This payment is in a finished reconciliation. Undo the reconciliation first.",
    );
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");

    // From the Stripe dashboard: acknowledged, the payment is unchanged, the owner is told.
    stripe.dashboardRefund(2500);
    const hook = await s.chargeRefunded("evt_refund_locked");
    expect(hook.status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    const notice = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .find((e) => e.type === "payments.refund_not_applied");
    expect((notice?.payloadJson as Record<string, unknown> | undefined)?.message).toBe(
      "This payment is in a finished reconciliation. Undo the reconciliation first.",
    );

    // After undoing the reconciliation, the next sync records the dashboard refund.
    undoReconciliation(s.t.db, recId);
    const synced = await s.t.request("GET", s.refundPath);
    expect(synced.status).toBe(200);
    expect(s.payment().amount).toBe("75.00");
  });

  it("won't lower a payment dated in locked books, from the app or a webhook", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const pay = s.payment();
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: pay.date });

    const res = await s.refund({ amount: "30.00" });
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("Your books are locked through");
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");

    stripe.dashboardRefund(2500);
    const hook = await s.chargeRefunded("evt_refund_books_locked");
    expect(hook.status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect(
      s.t.db
        .select()
        .from(schema.appEvents)
        .all()
        .some((e) => e.type === "payments.refund_not_applied"),
    ).toBe(true);

    // Moving the lock date back lets the next sync record the dashboard refund.
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "" });
    expect((await s.t.request("GET", s.refundPath)).status).toBe(200);
    expect(s.payment().amount).toBe("75.00");
  });

  it("refunds part of a payment through Stripe and updates the payment and invoice", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect(s.invoice().v3Status).toBe("paid");

    const res = await s.refund({
      amount: "30.00",
      reason: "requested_by_customer",
      requestId: "req-partial-1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts).toHaveLength(1);
    const { params, idempotencyKey } = stripe.posts[0];
    expect(params.get("payment_intent")).toBe("pi_1");
    expect(params.get("amount")).toBe("3000");
    expect(params.get("reason")).toBe("requested_by_customer");
    expect(idempotencyKey).toMatch(/^freshbos-refund-/);
    expect(res.json.data).toMatchObject({
      refunded: "30.00",
      refundable: "70.00",
      charged: "100.00",
    });

    expect(s.payment().amount).toBe("70.00");
    expect(s.invoice()).toMatchObject({ outstanding: "30.00", paymentStatus: "partial" });
    expect(s.order().status).toBe("partially_refunded");

    // Stripe's webhooks for the same refund change nothing, however often they arrive.
    for (const id of ["evt_r1", "evt_r1", "evt_r2"]) {
      expect((await s.chargeRefunded(id)).status).toBe(200);
    }
    expect(
      (
        await s.webhook({
          id: "evt_r3",
          type: "refund.updated",
          data: { object: stripe.refunds[0] },
        })
      ).status,
    ).toBe(200);
    expect(s.payment().amount).toBe("70.00");
    expect(s.invoice().outstanding).toBe("30.00");

    // A second partial refund, then the rest.
    expect((await s.refund({ amount: "20", requestId: "req-partial-2" })).status).toBe(200);
    expect(s.payment().amount).toBe("50.00");
    const rest = await s.refund({ requestId: "req-rest-0001" });
    expect(rest.status).toBe(200);
    expect(stripe.posts.at(-1)!.params.get("amount")).toBe("5000");
    expect(s.payment().amount).toBe("0.00");
    expect(s.invoice()).toMatchObject({
      outstanding: "100.00",
      paymentStatus: "unpaid",
      v3Status: "sent",
    });
    expect(s.order().status).toBe("refunded");

    // Nothing left to refund.
    expect((await s.refund({ requestId: "req-again-01" })).status).toBe(409);
    expect(stripe.posts).toHaveLength(3);
  });

  it("refunds in full by default", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.refund({});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts[0].params.get("amount")).toBe("10000");
    expect(s.payment().amount).toBe("0.00");
    expect(s.invoice().paymentStatus).toBe("unpaid");
    const reports = await s.t.request(
      "GET",
      "/api/reports/online-payments?start=2000-01-01&end=2100-01-01",
    );
    expect(reports.status, JSON.stringify(reports.json)).toBe(200);
    const report = reports.json.data ?? reports.json;
    const line = report.rows.find((r: { kind: string }) => r.kind === "line");
    // Status, gross, refunded, fee, net.
    expect(line.cells.slice(4)).toEqual(["REFUNDED", 100, 100, 0, 0]);
  });

  it("won't refund more than is left, and checks before calling Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.refund({ amount: "100.01" });
    expect(res.status).toBe(400);
    expect(stripe.posts).toHaveLength(0);
    expect((await s.refund({ amount: "0" })).status).toBe(400);
    expect(s.payment().amount).toBe("100.00");
  });

  it("won't refund an overpayment whose credit was already used, before any money moves", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // The client paid 100.00 too much on a second invoice: that became a credit, applied to a third.
    const second = String(
      (
        createTypedResource(s.t.db, "invoices", {
          clientSourceId: s.client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2099-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        }) as Record<string, unknown>
      ).sourceId,
    );
    const third = String(
      (
        createTypedResource(s.t.db, "invoices", {
          clientSourceId: s.client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2099-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        }) as Record<string, unknown>
      ).sourceId,
    );
    await s.webhook({
      id: "evt_over",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 20000,
          currency: "usd",
          payment_intent: "pi_2",
          metadata: { freshbos_kind: "invoice", invoice_source_id: second },
        },
      },
    });
    const credit = s.t.db.select().from(schema.creditNotes).all().at(-1)!;
    expect(credit.amount).toBe("100.00");
    const applied = await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: third,
      creditNoteSourceId: credit.sourceId,
      amount: "100.00",
    });
    expect(applied.status, JSON.stringify(applied.json)).toBe(201);
    const overpaid = s.t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, second))
      .get()!;
    const res = await s.t.request("POST", `/api/payments/${overpaid.sourceId}/refund`, {
      amount: "50.00",
    });
    expect(res.status).toBe(409);
    expect(stripe.posts).toHaveLength(0);
    expect(
      s.t.db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.sourceId, overpaid.sourceId))
        .get()!.amount,
    ).toBe("200.00");
  });

  it("refunds once when the request is sent again after a lost response", async () => {
    const s = await setup();
    const stripe = fakeStripe({ loseFirstResponse: true });
    const body = { amount: "25.00", requestId: "req-lost-0001" };
    expect((await s.refund(body)).status).toBe(502);
    const retry = await s.refund(body);
    expect(retry.status, JSON.stringify(retry.json)).toBe(200);
    expect(stripe.refunds).toHaveLength(1);
    expect(stripe.posts[0].idempotencyKey).toBe(stripe.posts[1].idempotencyKey);
    expect(s.payment().amount).toBe("75.00");
  });

  it("records refunds made in the Stripe dashboard, once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    stripe.dashboardRefund(4000);
    expect((await s.chargeRefunded("evt_dash")).status).toBe(200);
    expect((await s.chargeRefunded("evt_dash")).status).toBe(200);
    expect(s.payment().amount).toBe("60.00");
    expect(s.invoice().outstanding).toBe("40.00");
    const raw = s.payment().rawJson as Record<string, any>;
    expect(raw.stripe_refunds).toEqual([
      expect.objectContaining({ id: "re_dash_1", amount: "40.00", source: "stripe" }),
    ]);

    // The refund modal's sync agrees, and only 60.00 is left to refund.
    const info = await s.t.request("GET", s.refundPath);
    expect(info.json.data).toMatchObject({ refunded: "40.00", refundable: "60.00" });
    expect(s.payment().amount).toBe("60.00");

    // A notification for the owner.
    const events = s.t.db.select().from(schema.appEvents).all();
    expect(events.filter((e) => e.type === "payments.refunded")).toHaveLength(1);
  });

  it("counts a pending refund only once it succeeds, and never a failed one", async () => {
    const s = await setup();
    const stripe = fakeStripe({ refundStatus: "pending" });
    expect((await s.refund({ amount: "10" })).status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect((await s.t.request("GET", s.refundPath)).json.data).toMatchObject({
      pending: "10.00",
      refundable: "90.00",
    });

    stripe.refunds[0].status = "succeeded";
    const updated = { id: "evt_u1", type: "refund.updated", data: { object: stripe.refunds[0] } };
    expect((await s.webhook(updated)).status).toBe(200);
    expect(s.payment().amount).toBe("90.00");

    // An older event arriving late doesn't undo it.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const stale = { ...stripe.refunds[0], status: "pending" };
    expect(
      (await s.webhook({ id: "evt_old", type: "refund.created", data: { object: stale } })).status,
    ).toBe(200);
    expect(s.payment().amount).toBe("90.00");

    // A refund that fails later gives the amount back to the payment.
    const failed = { ...stripe.refunds[0], status: "failed" };
    expect(
      (await s.webhook({ id: "evt_f", type: "refund.failed", data: { object: failed } })).status,
    ).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect(s.invoice().paymentStatus).toBe("paid");
  });

  it("ignores refunds of charges Freshbos didn't record", async () => {
    const s = await setup();
    fakeStripe();
    const res = await s.webhook({
      id: "evt_other",
      type: "charge.refunded",
      data: { object: { id: "ch_x", payment_intent: "pi_other" } },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ignored: true });
  });

  it("only refunds Stripe payments", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const manual = (
      await s.t.request("POST", "/api/resources/payments", {
        clientSourceId: s.client.sourceId,
        amount: "10.00",
        type: "Check",
      })
    ).json.data;
    expect((await s.t.request("POST", `/api/payments/${manual.sourceId}/refund`, {})).status).toBe(
      409,
    );
    expect((await s.t.request("POST", "/api/payments/nope/refund", {})).status).toBe(404);
    expect(stripe.posts).toHaveLength(0);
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
    expect((await s.refund({})).status).toBe(403);
    expect((await s.t.request("GET", s.refundPath)).status).toBe(403);
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");
  });
});
