/**
 * The virtual terminal (FreshBooks Advanced Payments, "Charge Card",
 * https://support.freshbooks.com/hc/en-us/articles/360007126671): an owner or admin enters a
 * client's card on an invoice and charges it, optionally saving it for AutoPay.
 *
 * The card is typed into Stripe Elements, Stripe's own field in the browser, and confirmed there
 * against a PaymentIntent Freshbos made (src/server/ops/virtual-terminal.ts); the card number never
 * reaches Freshbos. The payment is recorded once, from a PaymentIntent read from Stripe (the confirm
 * call) or Stripe's verified webhook (payment_intent.succeeded), whichever comes first.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { invoices, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { createTypedResource, inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import { fromStripeAmount } from "../stripe";
import type { SavedCardDetails } from "../stripe";
import { cardLabel, storeSavedCard } from "./saved-cards";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export const VIRTUAL_TERMINAL_KIND = "virtual_terminal";

/**
 * Records a succeeded virtual-terminal PaymentIntent as a payment on its invoice (and saves the card
 * when staff ticked "Save card"). Returns false when it was recorded before or isn't one of ours.
 */
export function recordVirtualTerminalPayment(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase; recordEvent: RecordEvent },
  intent: Record<string, any>,
  savedCard: SavedCardDetails | null,
  actor: string,
): boolean {
  const { db, sqlite, recordEvent } = deps;
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  if (meta.freshbos_kind !== VIRTUAL_TERMINAL_KIND || intent.status !== "succeeded") return false;
  const paymentIntentId = String(intent.id ?? "");
  if (!paymentIntentId) return false;
  return inTransaction(db, () => {
    const inv = db
      .select()
      .from(invoices)
      .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
      .get();
    if (!inv) return false;
    if (!recordStripeEventOnce(sqlite, `pi:${paymentIntentId}`, "payment_intent.succeeded"))
      return false;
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
      amount: Number(amountText),
      currencyCode: currency,
      date: today,
      type: "Credit Card",
      gateway: "Stripe",
      transactionId: paymentIntentId,
      note: `Card charged by ${meta.charged_by ? String(meta.charged_by) : "staff"} (Stripe ${paymentIntentId})`,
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
        rawJson: { payment_intent: paymentIntentId, virtual_terminal: true },
      })
      .onConflictDoNothing()
      .run();
    audit.created("payments", payment.sourceId);
    // Staff charged the card: the payment is theirs, through Stripe.
    audit.record(
      recordEvent,
      meta.charged_by ? `${String(meta.charged_by)} (Stripe)` : "Stripe",
      actor,
    );
    if (savedCard && inv.clientSourceId && meta.save_card === "1") {
      storeSavedCard(db, inv.clientSourceId, savedCard);
      recordEvent("clients.card_saved", actor, {
        clientSourceId: inv.clientSourceId,
        card: cardLabel(savedCard),
      });
    }
    recordEvent("invoice.paid", actor, {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
      currencyCode: currency,
      virtualTerminal: true,
    });
    return true;
  });
}
