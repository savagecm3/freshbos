/**
 * PayPal, the second payment gateway (FreshBooks: "Accept online payments with PayPal",
 * https://support.freshbooks.com/hc/en-us/articles/360049689732). When PayPal is switched on in
 * Settings → Payments (client ID, secret and webhook ID), clients choose between paying by card or
 * bank through Stripe and paying with PayPal on the invoice's page.
 *
 * - POST /api/public/invoices/:token/paypal creates a PayPal order (Orders v2) for the amount the
 *   client chose (balance, deposit, installment or a partial amount, plus a tip), the same rules as
 *   Stripe Checkout, and returns PayPal's approval page.
 * - The client approves at PayPal and comes back; the portal calls
 *   POST /api/public/invoices/:token/paypal-capture, which captures the order. PayPal's verified
 *   webhook (CHECKOUT.ORDER.APPROVED) does the same when the client never comes back.
 * - A capture is recorded from PayPal's own answer or the verified PAYMENT.CAPTURE.COMPLETED webhook,
 *   once (a marker per capture, committed with the payment). A pending capture (an eCheck) is
 *   recorded when PayPal completes it.
 * - Only the invoice's latest order is captured, and only while the invoice still owes what it pays,
 *   so two orders (or a Stripe payment in between) can't both be charged.
 * - Refunds go through the same Refund action as Stripe (src/server/ops/payment-refunds.ts);
 *   PAYMENT.CAPTURE.REFUNDED syncs refunds made in PayPal.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { invoices, onlinePaymentOrders, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatMinor } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import { applyStripeRefunds, paypalOrderForCapture } from "../payments/refunds";
import {
  capturePayPalOrder,
  createPayPalOrder,
  getPayPalOrder,
  parsePayPalCapture,
  parsePayPalRefund,
  refundStatusOf,
  verifyPayPalWebhook,
} from "../paypal";
import type { PayPalCapture, PayPalConfig, PayPalOrder } from "../paypal";
import { createTypedResource, inTransaction } from "../repositories/resources";
import { expireStripeCheckoutSession, getStripeCheckoutSession } from "../stripe";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import { InvoiceCheckoutInput, oneAtATime, resolveInvoicePayAmount } from "./public";
import {
  findInvoiceByToken,
  getPayPalCheckoutConfig,
  getPayPalConfig,
  getStripeConfig,
  invoiceOutstandingMinor,
  isInvoicePayable,
  paymentInstructions,
  publicBase,
  publicRateLimit,
  toNumber,
} from "./public-shared";
import type { InvoiceRow } from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Largest webhook payload we accept. */
export const PAYPAL_WEBHOOK_MAX_BYTES = 512 * 1024;

type OrderNote = { id: string; tipMinor: number; chargeMinor: number; at: string };

function paypalOrdersOf(inv: Pick<InvoiceRow, "rawJson">): OrderNote[] {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return Array.isArray(raw.paypal_orders)
    ? (raw.paypal_orders as unknown[]).filter(
        (o): o is OrderNote => isRecord(o) && typeof o.id === "string",
      )
    : [];
}

/** The order the client was last sent to PayPal with: the only one Freshbos captures. */
function currentOrder(inv: Pick<InvoiceRow, "rawJson">): OrderNote | null {
  const list = paypalOrdersOf(inv);
  return list.length ? list[list.length - 1] : null;
}

function loadInvoice(ctx: OpContext, sourceId: string | null | undefined) {
  if (!sourceId) return undefined;
  return ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
}

function paypalFailure(err: unknown): OpError {
  if (err instanceof OpError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new OpError(502, message.slice(0, 300), { code: "paypal_error" });
}

// ---------------------------------------------------------------------------
// Pay with PayPal (client portal)
// ---------------------------------------------------------------------------

export const InvoicePayPalInput = InvoiceCheckoutInput;

/** POST /api/public/invoices/:token/paypal: a PayPal order for the amount chosen → { url }. */
export const invoicePayPal = defineOp({
  access: "public",
  input: InvoicePayPalInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const found = findInvoiceByToken(ctx, input.token);
    if (!found) throw new OpError(404, "Invoice not found");
    const paypal = getPayPalCheckoutConfig(ctx);
    if (!paypal)
      throw new OpError(501, "PayPal is not available for this invoice.", {
        code: "payment_unavailable",
        paymentInstructions: paymentInstructions(ctx, found.terms),
      });
    return oneAtATime(found.sourceId, async () => {
      const inv = findInvoiceByToken(ctx, input.token);
      if (!inv) throw new OpError(404, "Invoice not found");
      if (!isInvoicePayable(inv))
        throw new OpError(409, "This invoice cannot be paid online.", { code: "not_payable" });
      const { tipMinor, chargeMinor } = resolveInvoicePayAmount(ctx, inv, input);
      // A Stripe Checkout the client opened before switching to PayPal: never let both be paid.
      await closeStripeCheckout(ctx, inv);
      const profile = getBusinessProfile(ctx.db);
      const currency = (inv.currencyCode || profile.currency).toUpperCase();
      const encoded = encodeURIComponent(input.token);
      const base = publicBase(ctx);
      const n = paypalOrdersOf(inv).length + 1;
      let order: PayPalOrder;
      try {
        order = await createPayPalOrder(paypal, {
          amountMinor: chargeMinor,
          currency,
          description:
            `Invoice ${inv.invoiceNumber ?? ""}${profile.name ? ` — ${profile.name}` : ""}${tipMinor > 0 ? " (with tip)" : ""}`.trim(),
          customId: inv.sourceId,
          returnUrl: `${base}/view/invoice/${encoded}?paypal=return`,
          cancelUrl: `${base}/view/invoice/${encoded}?paypal=cancelled`,
          brandName: profile.name || null,
          requestId: `freshbos-paypal-order-${inv.sourceId}-${n}-${chargeMinor}-${tipMinor}`,
        });
      } catch (err) {
        ctx.services.recordEvent("paypal.order_failed", "public-api", {
          invoiceSourceId: inv.sourceId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        throw paypalFailure(err);
      }
      // Read again so an edit saved while PayPal answered isn't overwritten.
      const latest = loadInvoice(ctx, inv.sourceId);
      const raw = isRecord(latest?.rawJson) ? latest.rawJson : {};
      const list = [
        ...paypalOrdersOf({ rawJson: raw }).filter((o) => o.id !== order.id),
        { id: order.id, tipMinor, chargeMinor, at: new Date().toISOString() },
      ].slice(-20);
      ctx.db
        .update(invoices)
        .set({ rawJson: { ...raw, paypal_orders: list } })
        .where(eq(invoices.sourceId, inv.sourceId))
        .run();
      return { ok: true as const, url: order.approveUrl, orderId: order.id };
    });
  },
});

/**
 * Expires the invoice's open Stripe Checkout, or refuses when one was completed and its payment is
 * still being recorded (a bank debit clearing).
 */
async function closeStripeCheckout(ctx: OpContext, inv: InvoiceRow): Promise<void> {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const sessionId = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  const stripe = getStripeConfig(ctx);
  if (!sessionId || !stripe) return;
  const recorded = ctx.sqlite
    .prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?")
    .get(`session:${sessionId}`);
  if (recorded) return;
  try {
    const session = await getStripeCheckoutSession(stripe, sessionId);
    const failed =
      session?.paymentStatus !== "paid" &&
      (session?.paymentIntentStatus === "requires_payment_method" ||
        session?.paymentIntentStatus === "canceled");
    if (session?.status === "complete" && !failed)
      throw new OpError(
        409,
        "A payment for this invoice is already in progress. Refresh the page later to see it.",
        { code: "payment_in_progress" },
      );
    if (session?.status === "open") await expireStripeCheckoutSession(stripe, sessionId);
  } catch (err) {
    if (err instanceof OpError) throw err;
    throw new OpError(502, "Online payment is unavailable right now. Please try again shortly.", {
      code: "payment_unavailable",
    });
  }
}

export const PayPalCaptureInput = z.object({
  token: z.string().min(1).max(200),
  orderId: z
    .string()
    .regex(/^[A-Z0-9]{5,40}$/)
    .max(40),
});

/** POST /api/public/invoices/:token/paypal-capture: the client is back from PayPal. */
export const invoicePayPalCapture = defineOp({
  access: "public",
  input: PayPalCaptureInput,
  run: async (ctx, { token, orderId }) => {
    publicRateLimit(ctx, "checkout", 20);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    const paypal = getPayPalConfig(ctx);
    if (!paypal) throw new OpError(501, "PayPal is not available for this invoice.");
    return oneAtATime(inv.sourceId, () => captureForInvoice(ctx, paypal, inv.sourceId, orderId));
  },
});

/**
 * Captures the invoice's current PayPal order and records what PayPal captured. Safe to call more
 * than once (the return page and the webhook both do): PayPal returns the earlier capture, and each
 * capture is recorded once.
 */
async function captureForInvoice(
  ctx: OpContext,
  paypal: PayPalConfig,
  invoiceSourceId: string,
  orderId: string,
): Promise<{ ok: true; status: "paid" | "pending" | "ignored"; recorded?: number }> {
  const inv = loadInvoice(ctx, invoiceSourceId);
  if (!inv) throw new OpError(404, "Invoice not found");
  const note = paypalOrdersOf(inv).find((o) => o.id === orderId);
  if (!note) throw new OpError(404, "This PayPal payment isn't for this invoice.");
  const already = ctx.sqlite
    .prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?")
    .get(`paypal:order:${orderId}`);
  if (!already) {
    // Only the latest order, and only while the invoice still owes what it pays: an older order the
    // client approved, or one overtaken by another payment, is never charged.
    if (currentOrder(inv)?.id !== orderId)
      throw new OpError(409, "This PayPal payment was replaced by a newer one. Please pay again.", {
        code: "stale_order",
      });
    if (!isInvoicePayable(inv) || note.chargeMinor - note.tipMinor > invoiceOutstandingMinor(inv))
      throw new OpError(409, "This invoice has already been paid.", { code: "not_payable" });
  }
  let order: PayPalOrder;
  try {
    order = await capturePayPalOrder(paypal, orderId);
  } catch (err) {
    throw paypalFailure(err);
  }
  if (order.customId && order.customId !== invoiceSourceId)
    throw new OpError(409, "This PayPal payment isn't for this invoice.");
  let recorded = 0;
  let pending = false;
  for (const capture of order.captures) {
    if (capture.status === "COMPLETED") {
      if (recordPayPalCapture(ctx, { ...capture, orderId: capture.orderId ?? orderId })) recorded++;
    } else if (capture.status === "PENDING") pending = true;
  }
  return {
    ok: true as const,
    status: pending && recorded === 0 ? "pending" : order.captures.length ? "paid" : "ignored",
    recorded,
  };
}

/**
 * Records a completed PayPal capture as a payment on its invoice, once. Returns false when it was
 * recorded before, or doesn't belong to an invoice here.
 */
export function recordPayPalCapture(ctx: OpContext, capture: PayPalCapture): boolean {
  const { db, sqlite, services } = ctx;
  return inTransaction(db, () => {
    const inv = loadInvoice(ctx, capture.customId);
    // A capture for something else on the merchant's PayPal account.
    if (!inv) return false;
    if (!recordStripeEventOnce(sqlite, `paypal:capture:${capture.id}`, "PAYMENT.CAPTURE.COMPLETED"))
      return false;
    if (capture.orderId)
      recordStripeEventOnce(sqlite, `paypal:order:${capture.orderId}`, "CHECKOUT.ORDER.COMPLETED");
    const profile = getBusinessProfile(db);
    const today = todayISO(profile.timezone);
    const currency = capture.currency || (inv.currencyCode ?? profile.currency).toUpperCase();
    const note = paypalOrdersOf(inv).find((o) => o.id === capture.orderId);
    // A tip isn't part of the invoice: Other Income in the Tips category, like Stripe.
    const tipMinor = Math.min(capture.amountMinor, Math.max(0, note?.tipMinor ?? 0));
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    if (tipMinor > 0) {
      const tip = createTypedResource(db, "otherIncomes", {
        categoryName: "Tips",
        paymentType: "PayPal",
        sourceName:
          inv.organization || [inv.firstName, inv.lastName].filter(Boolean).join(" ") || "Client",
        date: today,
        amount: formatMinor(tipMinor),
        currencyCode: currency,
        note: `Tip with invoice ${inv.invoiceNumber ?? inv.sourceId} (PayPal ${capture.id})`,
      }) as Record<string, unknown> | undefined;
      audit.created("otherIncomes", tip?.sourceId);
    }
    const amountMinor = capture.amountMinor - tipMinor;
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: toNumber(amountMinor),
      currencyCode: currency,
      date: today,
      type: "PayPal",
      gateway: "PayPal",
      transactionId: capture.id,
      note: `Paid online (PayPal ${capture.id})`,
    }) as Record<string, unknown>;
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `paypal-${capture.id}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        gateway: "PayPal",
        chargeId: capture.id,
        transactionDate: today,
        status: "paid",
        amount: formatMinor(capture.amountMinor),
        feeAmount: capture.feeMinor !== null ? formatMinor(capture.feeMinor) : null,
        netAmount: capture.netMinor !== null ? formatMinor(capture.netMinor) : null,
        currencyCode: currency,
        rawJson: { paypal_order_id: capture.orderId, capture_id: capture.id },
      })
      .onConflictDoNothing()
      .run();
    audit.created("payments", payment.sourceId);
    audit.record(services.recordEvent, "PayPal", "paypal");
    services.recordEvent("invoice.paid", "paypal", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: formatMinor(amountMinor),
      currencyCode: currency,
      gateway: "PayPal",
    });
    return true;
  });
}

// ---------------------------------------------------------------------------
// Refunds (used by src/server/ops/payment-refunds.ts and the webhook)
// ---------------------------------------------------------------------------

/** A PayPal capture's refunds, as PayPal has them now, in the refunds module's shape. */
export async function listPayPalRefunds(paypal: PayPalConfig, orderId: string, captureId: string) {
  const order = await getPayPalOrder(paypal, orderId);
  return order.refunds
    .filter((r) => !r.captureId || r.captureId === captureId)
    .map((r) => ({
      id: r.id,
      paymentIntentId: captureId,
      amount: Number(formatMinor(r.amountMinor)),
      currency: r.currency,
      status: refundStatusOf(r.status),
      reason: null,
      created: r.created,
    }));
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export const PayPalWebhookInput = z.object({
  rawBody: z.string(),
  headers: z.object({
    transmissionId: z.string().max(200).nullable(),
    transmissionTime: z.string().max(100).nullable(),
    transmissionSig: z.string().max(4096).nullable(),
    certUrl: z.string().max(2048).nullable(),
    authAlgo: z.string().max(100).nullable(),
  }),
});

/** POST /api/webhooks/paypal: PayPal events, verified with PayPal before anything is done. */
export const webhook = defineOp({
  access: "public",
  input: PayPalWebhookInput,
  run: async (ctx, { rawBody, headers }) => {
    const paypal = getPayPalConfig(ctx);
    if (!paypal?.webhookId) throw new OpError(501, "PayPal webhooks are not configured");
    if (rawBody.length > PAYPAL_WEBHOOK_MAX_BYTES) throw new OpError(413, "Payload too large");
    let event: { id?: string; event_type?: string; resource?: Record<string, any> };
    try {
      // Parsed before it's sent to PayPal for verification: it must be one JSON value.
      event = JSON.parse(rawBody);
    } catch {
      throw new OpError(400, "Invalid JSON");
    }
    if (!isRecord(event)) throw new OpError(400, "Invalid JSON");
    let verified = false;
    try {
      verified = await verifyPayPalWebhook(paypal, rawBody, headers);
    } catch (err) {
      // PayPal couldn't be asked: let PayPal send it again.
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't verify the webhook");
    }
    if (!verified) throw new OpError(400, "Invalid signature");

    const type = String(event.event_type ?? "");
    const resource: Record<string, any> = isRecord(event.resource) ? event.resource : {};
    if (type === "CHECKOUT.ORDER.APPROVED") {
      // The client approved but may never come back to the invoice page: capture here.
      const orderId = stringOrNull(resource.id);
      const invoiceSourceId = stringOrNull(resource.purchase_units?.[0]?.custom_id);
      const inv = loadInvoice(ctx, invoiceSourceId);
      if (!orderId || !inv || currentOrder(inv)?.id !== orderId)
        return { ok: true as const, ignored: true };
      try {
        const res = await oneAtATime(inv.sourceId, () =>
          captureForInvoice(ctx, paypal, inv.sourceId, orderId),
        );
        return { ok: true as const, status: res.status };
      } catch (err) {
        // Paid meanwhile, or replaced: nothing to capture. Anything else: PayPal retries.
        if (err instanceof OpError && err.status === 409)
          return { ok: true as const, ignored: true };
        throw err;
      }
    }
    if (type === "PAYMENT.CAPTURE.COMPLETED") {
      const capture = parsePayPalCapture(resource);
      if (!capture || capture.status !== "COMPLETED") return { ok: true as const, ignored: true };
      const recorded = recordPayPalCapture(ctx, capture);
      return { ok: true as const, ...(recorded ? {} : { duplicate: true }) };
    }
    if (type === "PAYMENT.CAPTURE.REFUNDED" || type === "PAYMENT.CAPTURE.REVERSED") {
      return refundEvent(ctx, paypal, type, resource);
    }
    return { ok: true as const, ignored: true };
  },
});

/** A refund (or reversal) made in PayPal: re-read the capture's refunds and reconcile by id. */
async function refundEvent(
  ctx: OpContext,
  paypal: PayPalConfig,
  type: string,
  resource: Record<string, any>,
) {
  const { db, services } = ctx;
  const refund = parsePayPalRefund(resource);
  const captureId = refund?.captureId ?? null;
  if (!captureId) return { ok: true as const, ignored: true };
  const order = paypalOrderForCapture(db, captureId);
  const payment = order?.paymentSourceId
    ? db.select().from(payments).where(eq(payments.sourceId, order.paymentSourceId)).get()
    : undefined;
  if (!order || !payment) return { ok: true as const, ignored: true };
  const orderId = isRecord(order.rawJson) ? stringOrNull(order.rawJson.paypal_order_id) : null;
  let incoming;
  let authoritative = false;
  try {
    if (!orderId) throw new Error("No PayPal order id");
    incoming = await listPayPalRefunds(paypal, orderId, captureId);
    authoritative = true;
  } catch {
    incoming = refund
      ? [
          {
            id: refund.id,
            paymentIntentId: captureId,
            amount: Number(formatMinor(refund.amountMinor)),
            currency: refund.currency,
            status: refundStatusOf(refund.status),
            reason: null,
            created: refund.created,
          },
        ]
      : [];
  }
  try {
    const { newlyRefunded } = applyStripeRefunds(db, services.recordEvent, {
      payment,
      order,
      incoming,
      authoritative,
      source: "paypal",
      actor: "paypal-webhook",
    });
    return { ok: true as const, refunded: newlyRefunded.length, type };
  } catch (err) {
    const inv = payment.invoiceSourceId ? loadInvoice(ctx, payment.invoiceSourceId) : undefined;
    services.recordEvent("payments.refund_not_applied", "paypal-webhook", {
      paymentSourceId: payment.sourceId,
      invoiceSourceId: payment.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      organization: inv?.organization ?? null,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return { ok: true as const, ignored: true };
  }
}
