/**
 * The virtual terminal (FreshBooks Advanced Payments → Charge Card,
 * https://support.freshbooks.com/hc/en-us/articles/360007126671), owners and admins only:
 *
 * - GET  /api/invoices/:sourceId/charge: whether it's available (Stripe ready and a publishable key
 *   in Settings → Payments), the publishable key, what's due and the currency.
 * - POST /api/invoices/:sourceId/charge: a card PaymentIntent for the amount (up to what's due),
 *   optionally set up to save the card for AutoPay → its client secret, which the browser confirms
 *   with Stripe Elements. The card is entered in Stripe's field and goes straight to Stripe.
 * - POST /api/invoices/:sourceId/charge/confirm: reads the PaymentIntent back from Stripe and records
 *   the payment if it succeeded (the webhook does the same; whichever is first records it, once).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clients, invoices } from "../../db/schema";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import { getSavedCard, isAutoBillPending } from "../payments/saved-cards";
import { recordVirtualTerminalPayment, VIRTUAL_TERMINAL_KIND } from "../payments/virtual-terminal";
import {
  createCardPaymentIntent,
  createStripeCustomer,
  getStripePaymentIntentFull,
  savedMethodFromPaymentIntent,
} from "../stripe";
import { sessionOf } from "./domain-shared";
import { getStripeCheckoutConfig, invoiceOutstandingMinor, settingsOf } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const ChargeInfoInput = z.object({ sourceId: z.string().min(1).max(200) });
export const ChargeInput = ChargeInfoInput.extend({
  amount: z
    .union([z.string().max(40), z.number()])
    .optional()
    .nullable(),
  saveCard: z.boolean().optional(),
  /** Made once per Charge card form: a retried request gets the same PaymentIntent back. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});
export const ChargeConfirmInput = ChargeInfoInput.extend({
  paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9]{1,80}$/),
});

function requireAdmin(ctx: OpContext) {
  const role = sessionOf(ctx).member.role;
  if (role !== "owner" && role !== "admin")
    throw new OpError(403, "Only owners and admins can charge a client's card");
}

function publishableKey(ctx: OpContext): string | null {
  const key = stringOrNull(settingsOf(ctx).payments?.stripePublishableKey);
  return key && /^pk_(live|test)_[A-Za-z0-9]+$/.test(key) ? key : null;
}

function loadInvoice(ctx: OpContext, sourceId: string) {
  const inv = ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  if (!inv || (inv.visibilityState ?? 0) !== 0) throw new OpError(404, "Invoice not found");
  assertVisible(ctx, "invoices", inv);
  return inv;
}

export const info = defineOp({
  access: "session",
  input: ChargeInfoInput,
  run: (ctx, { sourceId }) => {
    requireAdmin(ctx);
    const inv = loadInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    const key = publishableKey(ctx);
    return {
      ok: true as const,
      data: {
        available: Boolean(stripe && key),
        reason: !stripe
          ? "Set up Stripe in Settings → Payments first."
          : !key
            ? "Add your Stripe publishable key in Settings → Payments to charge cards here."
            : null,
        publishableKey: stripe ? key : null,
        outstanding: formatMinor(invoiceOutstandingMinor(inv)),
        currencyCode: (
          inv.currencyCode ||
          settingsOf(ctx).business?.currency ||
          "USD"
        ).toUpperCase(),
        canSaveCard: Boolean(inv.clientSourceId),
      },
    };
  },
});

export const create = defineOp({
  access: "session",
  input: ChargeInput,
  run: async (ctx, { sourceId, amount, saveCard, requestId }) => {
    requireAdmin(ctx);
    const inv = loadInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    const key = publishableKey(ctx);
    if (!stripe || !key)
      throw new OpError(
        409,
        "Charging a card needs Stripe and its publishable key in Settings → Payments.",
      );
    if (isAutoBillPending(inv))
      throw new OpError(
        409,
        "The client's saved payment method is being charged for this invoice.",
      );
    const outstandingMinor = invoiceOutstandingMinor(inv);
    if (outstandingMinor <= 0) throw new OpError(409, "This invoice has nothing left to pay.");
    const amountMinor =
      amount === undefined || amount === null || amount === ""
        ? outstandingMinor
        : parseMinor(amount);
    if (!(amountMinor > 0)) throw new OpError(400, "Enter an amount greater than 0");
    if (amountMinor > outstandingMinor)
      throw new OpError(
        400,
        `You can charge up to ${formatMinor(outstandingMinor)} on this invoice`,
      );
    const save = Boolean(saveCard && inv.clientSourceId);
    const currency = (
      inv.currencyCode ||
      settingsOf(ctx).business?.currency ||
      "USD"
    ).toUpperCase();
    const auth = sessionOf(ctx);
    let customerId: string | null = null;
    try {
      if (save && inv.clientSourceId) {
        customerId = getSavedCard(ctx.db, inv.clientSourceId)?.customerId ?? null;
        if (!customerId) {
          const client = ctx.db
            .select()
            .from(clients)
            .where(eq(clients.sourceId, inv.clientSourceId))
            .get();
          customerId = await createStripeCustomer(stripe, {
            name:
              client?.organization ||
              [client?.firstName, client?.lastName].filter(Boolean).join(" ") ||
              null,
            email: client?.email || null,
            idempotencyKey: `freshbos-customer-${inv.clientSourceId}`,
            metadata: { freshbos_client_source_id: inv.clientSourceId },
          });
        }
      }
      const intent = await createCardPaymentIntent(stripe, {
        amount: formatMinor(amountMinor),
        currency,
        customerId,
        saveCard: save,
        description: `Invoice ${inv.invoiceNumber ?? inv.sourceId}`,
        idempotencyKey: `freshbos-vt-${inv.sourceId}-${requestId}-${amountMinor}-${save ? 1 : 0}`,
        metadata: {
          freshbos_kind: VIRTUAL_TERMINAL_KIND,
          invoice_source_id: inv.sourceId,
          charged_by: (auth.member.fullName || auth.member.email || "staff").slice(0, 100),
          ...(save ? { save_card: "1" } : {}),
        },
      });
      ctx.services.recordEvent("invoice.card_charge_started", "domain-api", {
        userSourceId: auth.userSourceId,
        invoiceSourceId: inv.sourceId,
        amount: formatMinor(amountMinor),
        currencyCode: currency,
        saveCard: save,
      });
      return {
        ok: true as const,
        data: {
          paymentIntentId: intent.id,
          clientSecret: intent.clientSecret,
          publishableKey: key,
          amount: formatMinor(amountMinor),
          currencyCode: currency,
        },
      };
    } catch (err) {
      throw new OpError(
        502,
        err instanceof Error ? err.message : "Stripe couldn't start the charge",
      );
    }
  },
});

export const confirm = defineOp({
  access: "session",
  input: ChargeConfirmInput,
  run: async (ctx, { sourceId, paymentIntentId }) => {
    requireAdmin(ctx);
    loadInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) throw new OpError(409, "Stripe isn't set up.");
    let intent: Record<string, any> | null;
    try {
      intent = await getStripePaymentIntentFull(stripe, paymentIntentId);
    } catch (err) {
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the payment");
    }
    const meta = isRecord(intent?.metadata) ? intent.metadata : {};
    if (
      !intent ||
      meta.freshbos_kind !== VIRTUAL_TERMINAL_KIND ||
      meta.invoice_source_id !== sourceId
    )
      throw new OpError(404, "Payment not found");
    const recorded = recordVirtualTerminalPayment(
      { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
      intent,
      savedMethodFromPaymentIntent(intent),
      "domain-api",
    );
    return { ok: true as const, status: String(intent.status ?? ""), recorded };
  },
});
