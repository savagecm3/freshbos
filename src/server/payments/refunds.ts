/**
 * Refunds of online (Stripe and PayPal) payments, as in FreshBooks: a payment made through Stripe
 * Checkout, charged to a saved card, or paid with PayPal can be refunded in full or in part from
 * Freshbos, and refunds made in the Stripe dashboard or in PayPal sync back through the webhooks.
 *
 * Like FreshBooks, the payment itself is updated: its amount drops by what was refunded (to 0.00 for
 * a full refund), so the invoice goes back to Partially Paid, Sent or Overdue and every balance and
 * report that reads payments follows. The refunds are kept on the payment's raw_json under
 * `stripe_refunds`, keyed by Stripe's refund id, with `refunded_amount` (what was already taken off
 * the payment) and `original_amount`. Only succeeded refunds lower the payment; a pending one still
 * counts against what can be refunded. Every sync recomputes from the full list of refunds, so a
 * webhook delivered twice, or a refund recorded both from the app and from its webhook, is counted
 * once. The gateway order (online_payment_orders) shows Paid, Partially Refunded or Refunded.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoices, onlinePaymentOrders, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { loadReportBusinessInfo } from "../repositories/business-info";
import {
  inTransaction,
  recomputeClientBalances,
  recomputeInvoiceBalances,
} from "../repositories/resources";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import { assertPaymentAmountChangeable } from "../repositories/reconciliation-lock";
import type { StripeRefund } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type PaymentRow = typeof payments.$inferSelect;
type OrderRow = typeof onlinePaymentOrders.$inferSelect;

/** A refund as kept on the payment. */
export type PaymentRefund = {
  /** Stripe's refund id (re_…). */
  id: string;
  amount: string;
  status: string;
  reason: string | null;
  /** YYYY-MM-DD, in the business's timezone. */
  date: string;
  /** Where it was started: in Freshbos, or in Stripe or PayPal (seen through the webhook). */
  source: "freshbos" | "stripe" | "paypal";
};

const COUNTED = new Set(["succeeded"]);
/** Not refunded yet, but Stripe holds the amount for it: it can't be refunded again. */
const HELD = new Set(["succeeded", "pending", "requires_action"]);

export function paymentRefunds(rawJson: unknown): PaymentRefund[] {
  const list = isRecord(rawJson) ? rawJson.stripe_refunds : null;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (r): r is PaymentRefund => isRecord(r) && typeof r.id === "string" && r.id.length > 0,
  );
}

/** The Stripe order a payment came from, when it was paid online through Stripe. */
export function stripeOrderForPayment(
  db: DatabaseClient,
  paymentSourceId: string,
): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          eq(onlinePaymentOrders.paymentSourceId, paymentSourceId),
          eq(onlinePaymentOrders.gateway, "Stripe"),
        ),
      )
      .get() ?? null
  );
}

/**
 * True when one Stripe charge paid several invoices (the client portal's "Pay outstanding
 * invoices"). Its refunds can't be matched to one invoice, so they're recorded by hand.
 */
export function isSharedCharge(order: OrderRow): boolean {
  return isRecord(order.rawJson) && order.rawJson.shared_charge === true;
}

/** The PaymentIntent a Stripe order charged; null for an order without one. */
export function orderPaymentIntentId(order: OrderRow): string | null {
  const raw = isRecord(order.rawJson) ? order.rawJson : {};
  const pi = typeof raw.payment_intent === "string" ? raw.payment_intent : order.chargeId;
  return pi && pi.startsWith("pi_") ? pi : null;
}

/** The PayPal order a payment came from, when it was paid with PayPal. */
export function paypalOrderForPayment(
  db: DatabaseClient,
  paymentSourceId: string,
): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          eq(onlinePaymentOrders.paymentSourceId, paymentSourceId),
          eq(onlinePaymentOrders.gateway, "PayPal"),
        ),
      )
      .get() ?? null
  );
}

/** The PayPal order (and so the payment) of a capture. */
export function paypalOrderForCapture(db: DatabaseClient, captureId: string): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(eq(onlinePaymentOrders.chargeId, captureId), eq(onlinePaymentOrders.gateway, "PayPal")),
      )
      .get() ?? null
  );
}

/** The Stripe order (and so the payment) that charged a PaymentIntent. */
export function stripeOrderForPaymentIntent(
  db: DatabaseClient,
  paymentIntentId: string,
): OrderRow | null {
  return (
    db
      .select()
      .from(onlinePaymentOrders)
      .where(
        and(
          eq(onlinePaymentOrders.chargeId, paymentIntentId),
          eq(onlinePaymentOrders.gateway, "Stripe"),
        ),
      )
      .get() ?? null
  );
}

export type RefundState = {
  paymentSourceId: string;
  invoiceSourceId: string | null;
  currency: string;
  /** What Stripe charged. */
  chargedMinor: number;
  refundedMinor: number;
  pendingMinor: number;
  refundableMinor: number;
  refunds: PaymentRefund[];
};

export function refundState(payment: PaymentRow, order: OrderRow): RefundState {
  const refunds = paymentRefunds(payment.rawJson);
  const chargedMinor = parseMinor(order.amount);
  const sum = (set: Set<string>) =>
    refunds.filter((r) => set.has(r.status)).reduce((s, r) => s + parseMinor(r.amount), 0);
  const refundedMinor = sum(COUNTED);
  const heldMinor = sum(HELD);
  return {
    paymentSourceId: payment.sourceId,
    invoiceSourceId: payment.invoiceSourceId,
    currency: (order.currencyCode || payment.currencyCode || "").toUpperCase(),
    chargedMinor,
    refundedMinor,
    pendingMinor: heldMinor - refundedMinor,
    refundableMinor: Math.max(0, chargedMinor - heldMinor),
    refunds,
  };
}

export function refundStateDto(state: RefundState) {
  return {
    paymentSourceId: state.paymentSourceId,
    invoiceSourceId: state.invoiceSourceId,
    currencyCode: state.currency,
    charged: formatMinor(state.chargedMinor),
    refunded: formatMinor(state.refundedMinor),
    pending: formatMinor(state.pendingMinor),
    refundable: formatMinor(state.refundableMinor),
    refunds: state.refunds,
  };
}

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

function refundDate(refund: StripeRefund, timeZone: string): string {
  return todayISO(timeZone, refund.created ? new Date(refund.created * 1000) : new Date());
}

/**
 * Records Stripe's refunds of a payment and takes the newly refunded amount off it.
 *
 * `authoritative` means `incoming` is Stripe's full, current list (it may move a refund to any
 * status); otherwise it's one refund from a webhook, which never moves a finished refund back to
 * pending (webhooks can arrive out of order). Returns the refunds that succeeded in this call.
 * Throws (and changes nothing) when the invoice can't take the change, e.g. its overpayment credit
 * was already used, or the payment is in a finished bank reconciliation or dated in locked books.
 */
export function applyStripeRefunds(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  input: {
    payment: PaymentRow;
    order: OrderRow;
    incoming: StripeRefund[];
    authoritative: boolean;
    source: "freshbos" | "stripe" | "paypal";
    actor: string;
  },
): { newlyRefunded: PaymentRefund[]; state: RefundState } {
  return inTransaction(db, () => {
    // Read again inside the transaction: the caller's copy may predate an await.
    const payment =
      db.select().from(payments).where(eq(payments.sourceId, input.payment.sourceId)).get() ??
      input.payment;
    const order =
      db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, input.order.sourceId))
        .get() ?? input.order;
    const { timezone } = loadReportBusinessInfo(db);
    const audit = trackAutomaticChanges(db);
    audit.watch("payments", payment.sourceId);
    audit.watch("invoices", payment.invoiceSourceId);
    const before = paymentRefunds(payment.rawJson);
    const byId = new Map(before.map((r) => [r.id, r]));
    const newlyRefunded: PaymentRefund[] = [];
    for (const incoming of input.incoming) {
      const prev = byId.get(incoming.id);
      let status = incoming.status;
      if (!input.authoritative && prev && TERMINAL.has(prev.status) && !TERMINAL.has(status))
        status = prev.status;
      const next: PaymentRefund = {
        id: incoming.id,
        amount: formatMinor(parseMinor(incoming.amount)),
        status,
        reason: incoming.reason ?? prev?.reason ?? null,
        date: prev?.date ?? refundDate(incoming, timezone),
        source: prev?.source ?? input.source,
      };
      if (COUNTED.has(next.status) && !COUNTED.has(prev?.status ?? "")) newlyRefunded.push(next);
      byId.set(next.id, next);
    }
    const refunds = [...byId.values()];
    const raw = isRecord(payment.rawJson) ? { ...payment.rawJson } : {};
    const prevAppliedMinor = parseMinor(raw.refunded_amount as string | undefined);
    const appliedMinor = refunds
      .filter((r) => COUNTED.has(r.status))
      .reduce((s, r) => s + parseMinor(r.amount), 0);
    const deltaMinor = appliedMinor - prevAppliedMinor;
    // A payment in a finished bank reconciliation is locked: its amount can't drop. The webhook
    // acknowledges and notifies the owner; the app refuses before any money moves.
    if (deltaMinor !== 0) {
      assertPaymentAmountChangeable(db, payment.sourceId);
      // Same for a payment dated in locked books (Settings → Accounting).
      assertTransactionUnlocked(db, "payments", payment.sourceId);
    }
    const amountMinor = Math.max(0, parseMinor(payment.amount) - deltaMinor);
    const currency = (payment.currencyCode || order.currencyCode || "").toUpperCase();
    raw.stripe_refunds = refunds;
    raw.refunded_amount = formatMinor(appliedMinor);
    if (raw.original_amount === undefined)
      raw.original_amount = formatMinor(parseMinor(order.amount));
    raw.amount = { amount: formatMinor(amountMinor), code: currency };
    db.update(payments)
      .set({ amount: formatMinor(amountMinor), rawJson: raw })
      .where(eq(payments.sourceId, payment.sourceId))
      .run();

    const chargedMinor = parseMinor(order.amount);
    const orderStatus =
      appliedMinor <= 0 ? "paid" : appliedMinor >= chargedMinor ? "refunded" : "partially_refunded";
    const orderRaw = isRecord(order.rawJson) ? order.rawJson : {};
    db.update(onlinePaymentOrders)
      .set({
        status: orderStatus,
        rawJson: { ...orderRaw, refunded_amount: formatMinor(appliedMinor) },
      })
      .where(eq(onlinePaymentOrders.sourceId, order.sourceId))
      .run();

    if (deltaMinor !== 0) {
      // Recompute even for a deleted payment's invoice: it simply no longer counts.
      if (payment.invoiceSourceId) recomputeInvoiceBalances(db, payment.invoiceSourceId);
      else if (payment.clientSourceId) recomputeClientBalances(db, payment.clientSourceId);
    }
    const inv = payment.invoiceSourceId
      ? db.select().from(invoices).where(eq(invoices.sourceId, payment.invoiceSourceId)).get()
      : undefined;
    for (const r of newlyRefunded) {
      recordEvent("payments.refunded", input.actor, {
        paymentSourceId: payment.sourceId,
        invoiceSourceId: payment.invoiceSourceId,
        invoiceNumber: inv?.invoiceNumber ?? null,
        organization: inv?.organization ?? null,
        refundId: r.id,
        amount: r.amount,
        currencyCode: currency,
        full: orderStatus === "refunded",
        source: r.source,
      });
    }
    // The audit trail: the payment's lower amount and the invoice's balance, through the gateway.
    // A refund staff made in Freshbos also names them (the event's userSourceId).
    const gatewayName =
      input.source === "paypal" || order.gateway === "PayPal" ? "PayPal" : "Stripe";
    audit.record(recordEvent, gatewayName, input.actor);
    const updated = db.select().from(payments).where(eq(payments.sourceId, payment.sourceId)).get();
    return {
      newlyRefunded,
      state: refundState(updated ?? payment, { ...order, amount: order.amount }),
    };
  });
}
