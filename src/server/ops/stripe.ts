/**
 * POST /api/webhooks/stripe: the only place online payments are recorded.
 *
 * The route handler passes the raw body and the `Stripe-Signature` header; the signature is checked
 * here, inside the Durable Object, against the webhook secret (Worker secret or Settings → Payments).
 *
 * Events: checkout.session.completed / async_payment_succeeded (Checkout payments, and saving the
 * card or bank account for auto-bill clients), payment_intent.succeeded / payment_failed (auto-bill
 * charges of a saved card or bank account; a bank debit settles days later), payment_method.detached
 * (a card removed in Stripe), mandate.updated (a client revoked a bank debit mandate), and charge.refunded /
 * refund.created / refund.updated / refund.failed (refunds, including ones made in the Stripe
 * dashboard: see src/server/payments/refunds.ts).
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { checkoutLinks, clients, invoices, onlinePaymentOrders, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import {
  autoBillStateOf,
  cancelScheduledRetries,
  cardLabel,
  forgetMandate,
  forgetPaymentMethod,
  paymentTypeFor,
  recordAutoBillFailure,
  setAutoBillState,
  storeSavedCard,
} from "../payments/saved-cards";
import {
  applyStripeRefunds,
  isSharedCharge,
  stripeOrderForPaymentIntent,
} from "../payments/refunds";
import { recordVirtualTerminalPayment, VIRTUAL_TERMINAL_KIND } from "../payments/virtual-terminal";
import { createTypedResource, inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import {
  fromStripeAmount,
  getSavedCardFromPaymentIntent,
  getStripePaymentIntentFull,
  isBankMethodType,
  savedMethodFromPaymentIntent,
  listStripeRefunds,
  parseStripeRefund,
  verifyStripeSignature,
} from "../stripe";
import type { SavedCardDetails, StripeConfig, StripeRefund } from "../stripe";
import { PORTAL_CHECKOUT_KIND, recordPortalInvoicesPayment } from "./client-portal-pay";
import { getStripeConfig, sumMinor, taxFor, toNumber } from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Largest webhook payload we accept. */
export const STRIPE_WEBHOOK_MAX_BYTES = 512 * 1024;

export const StripeWebhookInput = z.object({
  rawBody: z.string(),
  signature: z.string().max(4096).nullable(),
});

type CheckoutSession = Record<string, any>;

export const webhook = defineOp({
  access: "public",
  input: StripeWebhookInput,
  run: async (ctx, { rawBody, signature }) => {
    const { db, sqlite, services } = ctx;
    const stripe = getStripeConfig(ctx);
    if (!stripe?.webhookSecret) throw new OpError(501, "Stripe webhooks are not configured");
    if (rawBody.length > STRIPE_WEBHOOK_MAX_BYTES) throw new OpError(413, "Payload too large");
    if (!(await verifyStripeSignature(rawBody, signature, stripe.webhookSecret)))
      throw new OpError(400, "Invalid signature");

    let event: { id?: string; type?: string; data?: { object?: CheckoutSession } };
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw new OpError(400, "Invalid JSON");
    }
    const type = String(event.type ?? "");
    if (type === "payment_intent.succeeded" || type === "payment_intent.payment_failed") {
      const intent = event.data?.object ?? {};
      if (intent.metadata?.freshbos_kind === VIRTUAL_TERMINAL_KIND)
        return virtualTerminalEvent(ctx, stripe, type, intent);
      return autoBillEvent(ctx, type, String(event.id ?? ""), intent);
    }
    if (REFUND_EVENTS.has(type)) return refundEvent(ctx, stripe, type, event.data?.object ?? {});
    if (type === "payment_method.detached") {
      const paymentMethodId = stringOrNull(event.data?.object?.id);
      if (paymentMethodId) forgetPaymentMethod(db, paymentMethodId);
      return { ok: true as const };
    }
    if (type === "mandate.updated") {
      // The client revoked the mandate (or their bank closed it): the account can't be debited again.
      const mandate = event.data?.object ?? {};
      const mandateId = stringOrNull(mandate.id);
      if (!mandateId || mandate.status !== "inactive") return { ok: true as const, ignored: true };
      const removed = forgetMandate(db, mandateId);
      if (removed)
        services.recordEvent("clients.card_removed", "stripe-webhook", {
          clientSourceId: removed.clientSourceId,
          card: cardLabel(removed),
          reason: "mandate_inactive",
        });
      return { ok: true as const };
    }
    if (
      type !== "checkout.session.completed" &&
      type !== "checkout.session.async_payment_succeeded"
    ) {
      return { ok: true as const, ignored: true };
    }
    const session = event.data?.object ?? {};
    if (session.payment_status !== "paid") return { ok: true as const, ignored: true };
    const sessionId = String(session.id ?? "");
    if (!sessionId) throw new OpError(400, "Missing session id");
    const eventKey = `session:${sessionId}`;

    const profile = getBusinessProfile(db);
    const meta = isRecord(session.metadata) ? session.metadata : {};
    const currency = String(session.currency ?? "").toUpperCase() || profile.currency;
    const amountMinor = parseMinor(fromStripeAmount(Number(session.amount_total ?? 0), currency));
    const amount = toNumber(amountMinor);
    const amountText = formatMinor(amountMinor);
    const chargeRef = String(session.payment_intent ?? sessionId);
    const today = todayISO(profile.timezone);

    const recordOrder = (
      paymentSourceId: string,
      invoiceSourceId: string,
      clientSourceId: string | null,
    ) => {
      db.insert(onlinePaymentOrders)
        .values({
          sourceId: `stripe-${sessionId}`,
          paymentSourceId,
          invoiceSourceId,
          clientSourceId,
          gateway: "Stripe",
          chargeId: chargeRef,
          transactionDate: today,
          status: "paid",
          amount: amountText,
          feeAmount: null,
          netAmount: null,
          currencyCode: currency,
          rawJson: {
            checkout_session_id: sessionId,
            payment_intent: session.payment_intent ?? null,
            event_id: event.id ?? null,
          },
        })
        .onConflictDoNothing()
        .run();
    };

    const kind = meta.freshbos_kind;
    if (kind !== "invoice" && kind !== "checkout_link" && kind !== PORTAL_CHECKOUT_KIND)
      return { ok: true as const, ignored: true };
    // Read before the transaction (it awaits Stripe); a failed lookup never fails the payment.
    const savedCard =
      (kind === "invoice" || kind === PORTAL_CHECKOUT_KIND) && meta.save_card === "1"
        ? await cardSavedBySession(ctx, stripe, session)
        : null;

    if (kind === PORTAL_CHECKOUT_KIND) {
      // Several invoices paid together in the client portal: one payment per invoice, all or none.
      return inTransaction(db, () => {
        if (!recordStripeEventOnce(sqlite, eventKey, type))
          return { ok: true as const, duplicate: true };
        return recordPortalInvoicesPayment(ctx, {
          session,
          eventId: event.id ? String(event.id) : null,
          currency,
          amountMinor,
          savedCard,
        });
      });
    }

    // The marker and everything recorded for the payment commit together: when any step fails nothing is
    // kept, so Stripe's retry records the payment once instead of finding a payment without its marker.
    return inTransaction(db, () => {
      if (!recordStripeEventOnce(sqlite, eventKey, type))
        return { ok: true as const, duplicate: true };
      if (kind === "invoice") {
        const inv = db
          .select()
          .from(invoices)
          .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
          .get();
        if (!inv) throw new OpError(404, "Invoice not found");
        const audit = trackAutomaticChanges(db);
        audit.watch("invoices", inv.sourceId);
        // A tip (Settings → Payment Options) isn't part of the invoice: it's recorded as Other Income
        // in the Tips category, and the rest pays the invoice.
        const tipMinor = Math.min(
          amountMinor,
          Math.max(0, parseMinor(meta.tip_amount as string | undefined)),
        );
        if (tipMinor > 0) {
          const tip = createTypedResource(db, "otherIncomes", {
            categoryName: "Tips",
            paymentType: "Credit Card",
            sourceName:
              inv.organization ||
              [inv.firstName, inv.lastName].filter(Boolean).join(" ") ||
              "Client",
            date: today,
            amount: formatMinor(tipMinor),
            currencyCode: currency,
            note: `Tip with invoice ${inv.invoiceNumber ?? inv.sourceId} (Stripe ${chargeRef})`,
          }) as Record<string, unknown> | undefined;
          audit.created("otherIncomes", tip?.sourceId);
        }
        const payment = createTypedResource(db, "payments", {
          invoiceSourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          amount: toNumber(amountMinor - tipMinor),
          currencyCode: currency,
          date: today,
          type: "Credit Card",
          gateway: "Stripe",
          transactionId: chargeRef,
          note: `Paid online (Stripe ${chargeRef})`,
        }) as Record<string, unknown>;
        audit.created("payments", payment.sourceId);
        recordOrder(String(payment.sourceId), inv.sourceId, inv.clientSourceId);
        audit.record(services.recordEvent, "Stripe", "stripe-webhook");
        if (savedCard && inv.clientSourceId) {
          storeSavedCard(db, inv.clientSourceId, savedCard);
          services.recordEvent("clients.card_saved", "stripe-webhook", {
            clientSourceId: inv.clientSourceId,
            card: cardLabel(savedCard),
          });
        }
        services.recordEvent("invoice.paid", "stripe-webhook", {
          invoiceSourceId: inv.sourceId,
          invoiceNumber: inv.invoiceNumber,
          organization: inv.organization,
          paymentSourceId: String(payment.sourceId),
          amount: amountText,
          currencyCode: currency,
        });
      } else {
        const link = db
          .select()
          .from(checkoutLinks)
          .where(eq(checkoutLinks.sourceId, String(meta.checkout_link_source_id ?? "")))
          .get();
        if (!link) throw new OpError(404, "Checkout link not found");
        const customer = isRecord(session.customer_details) ? session.customer_details : {};
        const email = stringOrNull(customer.email ?? session.customer_email)?.toLowerCase() ?? null;
        const fullName = stringOrNull(customer.name) ?? "";
        const [firstName, ...rest] = fullName.split(/\s+/).filter(Boolean);
        const address = isRecord(customer.address) ? customer.address : {};

        let clientRow = email
          ? db
              .select()
              .from(clients)
              .all()
              .find((cl) => (cl.email || "").toLowerCase() === email)
          : undefined;
        if (!clientRow) {
          const created = createTypedResource(db, "clients", {
            organization: fullName || email || "",
            firstName: firstName ?? "",
            lastName: rest.join(" "),
            email: email ?? "",
            pStreet: stringOrNull(address.line1) ?? "",
            pCity: stringOrNull(address.city) ?? "",
            pProvince: stringOrNull(address.state) ?? "",
            pCode: stringOrNull(address.postal_code) ?? "",
            pCountry: stringOrNull(address.country) ?? "",
            currencyCode: currency,
          }) as Record<string, unknown>;
          clientRow = db
            .select()
            .from(clients)
            .where(eq(clients.sourceId, String(created.sourceId)))
            .get();
        }
        const clientSourceId = clientRow?.sourceId ?? null;
        const baseAmount =
          parseMinor(meta.base_amount as string | undefined) > 0
            ? toNumber(parseMinor(meta.base_amount as string))
            : amount;
        const tipAmount = Math.max(0, toNumber(parseMinor(meta.tip_amount as string | undefined)));
        const tax = taxFor(ctx, link.taxSourceId);
        const lines: Array<Record<string, unknown>> = [
          {
            name: link.name || "Payment",
            description: link.description || "",
            qty: 1,
            unitCost: baseAmount,
            taxName1: tax.name,
            taxRate1: tax.rate,
          },
        ];
        if (tipAmount > 0)
          lines.push({ name: "Tip", description: "", qty: 1, unitCost: tipAmount });
        const invoice = createTypedResource(db, "invoices", {
          clientSourceId,
          organization: clientRow?.organization || fullName,
          firstName: clientRow?.firstName || firstName || "",
          lastName: clientRow?.lastName || rest.join(" "),
          createDate: today,
          dueDate: today,
          currencyCode: currency,
          status: "sent",
          description: link.name || "Online payment",
          lines,
        }) as Record<string, unknown>;
        const invoiceSourceId = String(invoice.sourceId);
        const audit = trackAutomaticChanges(db);
        audit.created("invoices", invoiceSourceId);
        const payment = createTypedResource(db, "payments", {
          invoiceSourceId,
          clientSourceId,
          amount,
          currencyCode: currency,
          date: today,
          type: "Credit Card",
          gateway: "Stripe",
          transactionId: chargeRef,
          note: `Paid online via checkout link (Stripe ${chargeRef})`,
        }) as Record<string, unknown>;
        audit.created("payments", payment.sourceId);
        recordOrder(String(payment.sourceId), invoiceSourceId, clientSourceId);
        audit.record(services.recordEvent, "Stripe", "stripe-webhook");
        const nextCount = (link.paymentsCount ?? 0) + 1;
        const nextCollected = formatMinor(sumMinor([link.totalCollected, amountText]));
        const linkRaw = isRecord(link.rawJson) ? link.rawJson : {};
        db.update(checkoutLinks)
          .set({
            paymentsCount: nextCount,
            totalCollected: nextCollected,
            rawJson: { ...linkRaw, payments_count: nextCount, total_collected: nextCollected },
          })
          .where(eq(checkoutLinks.sourceId, link.sourceId))
          .run();
        services.recordEvent("checkout_link.paid", "stripe-webhook", {
          checkoutLinkSourceId: link.sourceId,
          invoiceSourceId,
          paymentSourceId: String(payment.sourceId),
          amount: amountText,
          currencyCode: currency,
          customerName: clientRow?.organization || fullName,
        });
      }
      return { ok: true as const };
    });
  },
});

/** The card a Checkout payment saved for auto-bill. A failed lookup never fails the payment. */
async function cardSavedBySession(
  ctx: OpContext,
  stripe: StripeConfig,
  session: CheckoutSession,
): Promise<SavedCardDetails | null> {
  const paymentIntentId = stringOrNull(session.payment_intent);
  if (!paymentIntentId || !stringOrNull(session.customer)) return null;
  try {
    return await getSavedCardFromPaymentIntent(stripe, paymentIntentId);
  } catch (err) {
    ctx.services.recordEvent("stripe.card_not_saved", "stripe-webhook", {
      invoiceSourceId: stringOrNull(session.metadata?.invoice_source_id),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return null;
  }
}

/**
 * A card staff charged with Charge card (the virtual terminal). Its failures are shown to them in
 * the browser, so only a success is recorded; the card is saved when they ticked "Save card".
 */
async function virtualTerminalEvent(
  ctx: OpContext,
  stripe: StripeConfig,
  type: string,
  intent: Record<string, any>,
) {
  if (type !== "payment_intent.succeeded") return { ok: true as const, ignored: true };
  let full: Record<string, any> = intent;
  if (intent.metadata?.save_card === "1") {
    try {
      full = (await getStripePaymentIntentFull(stripe, String(intent.id ?? ""))) ?? intent;
    } catch {
      // The payment still counts; the card just isn't saved.
      full = intent;
    }
  }
  const recorded = recordVirtualTerminalPayment(
    { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
    { ...intent, ...full, metadata: intent.metadata, status: intent.status },
    savedMethodFromPaymentIntent(full),
    "stripe-webhook",
  );
  return { ok: true as const, ...(recorded ? {} : { duplicate: true }) };
}

/** payment_intent.succeeded / payment_failed for a saved card charged by auto-bill. */
function autoBillEvent(ctx: OpContext, type: string, eventId: string, intent: Record<string, any>) {
  const { db, sqlite, services } = ctx;
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  // Checkout payments also send payment_intent events; those are recorded from the session.
  if (meta.freshbos_kind !== "autobill") return { ok: true as const, ignored: true };
  const paymentIntentId = String(intent.id ?? "");
  if (!paymentIntentId) throw new OpError(400, "Missing payment intent id");
  const inv = db
    .select()
    .from(invoices)
    .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
    .get();
  // The invoice was deleted after the charge started: acknowledge, or Stripe retries for days.
  if (!inv) return { ok: true as const, ignored: true };

  const attempt = Math.max(1, Number(meta.autobill_attempt) || 1);
  const methodType = stringOrNull(meta.payment_method_type) ?? "card";
  const method = isBankMethodType(methodType) ? ("bank" as const) : ("card" as const);

  if (type === "payment_intent.payment_failed") {
    const eventKey = `pi_failed:${paymentIntentId}`;
    if (sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(eventKey))
      return { ok: true as const, duplicate: true };
    const prev = autoBillStateOf(inv);
    const message = String(intent.last_payment_error?.message ?? "The payment failed").slice(
      0,
      300,
    );
    // Already reported when Stripe declined the charge outright; an earlier attempt's failure
    // arriving late says nothing new; a paid invoice stays paid.
    const alreadyReported =
      (prev?.status === "failed" || prev?.status === "retrying") &&
      prev.paymentIntentId === paymentIntentId;
    const stale = (prev?.attempt ?? 1) > attempt || prev?.status === "paid";
    if (!alreadyReported && !stale) {
      // A bank debit can fail days after it was made (insufficient funds, closed account): the same
      // retry rule as a declined card.
      inTransaction(db, () => {
        recordAutoBillFailure(db, inv.sourceId, {
          attempt,
          paymentIntentId,
          code:
            stringOrNull(intent.last_payment_error?.decline_code) ??
            stringOrNull(intent.last_payment_error?.code),
          message,
          card: prev?.card ?? null,
          method,
          recordEvent: services.recordEvent,
        });
        recordStripeEventOnce(sqlite, eventKey, type);
      });
      return { ok: true as const };
    }
    recordStripeEventOnce(sqlite, eventKey, type);
    return { ok: true as const };
  }

  const eventKey = `pi:${paymentIntentId}`;
  // The marker and the payment commit together, like Checkout payments: a failed step keeps neither.
  return inTransaction(db, () => {
    if (!recordStripeEventOnce(sqlite, eventKey, type))
      return { ok: true as const, duplicate: true };
    const profile = getBusinessProfile(db);
    const currency = String(intent.currency ?? "").toUpperCase() || profile.currency;
    const amountMinor = parseMinor(
      fromStripeAmount(Number(intent.amount_received ?? intent.amount ?? 0), currency),
    );
    const amountText = formatMinor(amountMinor);
    const today = todayISO(profile.timezone);
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: toNumber(amountMinor),
      currencyCode: currency,
      date: today,
      type: paymentTypeFor(methodType),
      gateway: "Stripe",
      transactionId: paymentIntentId,
      note:
        method === "bank"
          ? `Saved bank account debited automatically (Stripe ${paymentIntentId})`
          : `Saved card charged automatically (Stripe ${paymentIntentId})`,
    }) as Record<string, unknown>;
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `stripe-${paymentIntentId}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        gateway: "Stripe",
        chargeId: paymentIntentId,
        transactionDate: today,
        status: "paid",
        amount: amountText,
        feeAmount: null,
        netAmount: null,
        currencyCode: currency,
        rawJson: { payment_intent: paymentIntentId, event_id: eventId || null, autobill: true },
      })
      .onConflictDoNothing()
      .run();
    setAutoBillState(db, inv.sourceId, { status: "paid", paymentIntentId });
    cancelScheduledRetries(db, inv.sourceId);
    audit.created("payments", payment.sourceId);
    audit.record(services.recordEvent, "Stripe", "stripe-webhook");
    services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
      currencyCode: currency,
      autoBill: true,
      autoBillMethod: method,
    });
    return { ok: true as const };
  });
}

const REFUND_EVENTS = new Set([
  "charge.refunded",
  "charge.refund.updated",
  "refund.created",
  "refund.updated",
  "refund.failed",
]);

/**
 * A refund made or changed in Stripe (from Freshbos or the Stripe dashboard). The payment's refunds
 * are re-read from Stripe and reconciled by refund id, so a repeated or out-of-order event, or the
 * webhook for a refund Freshbos already recorded, never takes the amount off twice.
 */
async function refundEvent(
  ctx: OpContext,
  stripe: StripeConfig,
  type: string,
  object: Record<string, any>,
) {
  const { db, services } = ctx;
  let fromEvent: StripeRefund[];
  let paymentIntentId: string | null;
  if (type === "charge.refunded") {
    paymentIntentId = stringOrNull(object.payment_intent);
    const list: unknown[] = Array.isArray(object.refunds?.data) ? object.refunds.data : [];
    fromEvent = list.map(parseStripeRefund).filter((r): r is StripeRefund => r !== null);
  } else {
    const refund = parseStripeRefund(object);
    paymentIntentId = refund?.paymentIntentId ?? null;
    fromEvent = refund ? [refund] : [];
  }
  if (!paymentIntentId) return { ok: true as const, ignored: true };
  // Only payments Freshbos recorded; other charges on the Stripe account aren't ours.
  const order = stripeOrderForPaymentIntent(db, paymentIntentId);
  const payment = order?.paymentSourceId
    ? db.select().from(payments).where(eq(payments.sourceId, order.paymentSourceId)).get()
    : undefined;
  if (!order || !payment) return { ok: true as const, ignored: true };
  if (isSharedCharge(order)) {
    // One charge paid several invoices: Stripe's refund doesn't say which. Tell the owner once
    // per refund (charge.refunded; the refund.* events for the same refund say nothing new).
    if (type !== "charge.refunded") return { ok: true as const, ignored: true };
    services.recordEvent("payments.refund_not_applied", "stripe-webhook", {
      paymentSourceId: payment.sourceId,
      invoiceSourceId: payment.invoiceSourceId,
      message:
        "A refund was made in Stripe for a payment that covered several invoices. Record it by editing those invoices' payments.",
    });
    return { ok: true as const, ignored: true };
  }

  let incoming = fromEvent;
  let authoritative = false;
  try {
    incoming = await listStripeRefunds(stripe, paymentIntentId);
    authoritative = true;
  } catch (err) {
    // Without the list, the event's own refund is enough; a charge.refunded event since API
    // version 2022-11-15 carries none, so let Stripe retry it.
    if (fromEvent.length === 0)
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the refunds");
  }
  try {
    const { newlyRefunded } = applyStripeRefunds(db, services.recordEvent, {
      payment,
      order,
      incoming,
      authoritative,
      source: "stripe",
      actor: "stripe-webhook",
    });
    return { ok: true as const, refunded: newlyRefunded.length };
  } catch (err) {
    // The invoice can't take the change (its overpayment credit was used). Acknowledge, so Stripe
    // stops retrying, and tell the owner; the payment's next refund sync records it.
    const inv = payment.invoiceSourceId
      ? db.select().from(invoices).where(eq(invoices.sourceId, payment.invoiceSourceId)).get()
      : undefined;
    services.recordEvent("payments.refund_not_applied", "stripe-webhook", {
      paymentSourceId: payment.sourceId,
      invoiceSourceId: payment.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      organization: inv?.organization ?? null,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return { ok: true as const, ignored: true };
  }
}
