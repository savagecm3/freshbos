/**
 * Client portal payments and saved card (FreshBooks: "Pay Outstanding Invoices" in the client
 * account, and the client's saved payment details; https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * - POST /api/portal/checkout { invoices: [{ token, amount? }] }: one Stripe Checkout for several
 *   of the signed-in client's invoices, all in one currency. The server computes every amount:
 *   the balance by default, or an amount the invoice's own rules allow (its deposit still due, or a
 *   partial payment when partial payments are on), checked like the single-invoice Checkout.
 *   Each invoice and its amount go in the session's metadata, which the verified webhook reads to
 *   record one payment per invoice, once, in one transaction (recordPortalInvoicesPayment).
 * - GET / DELETE /api/portal/saved-card: the client sees, and can remove, the card saved for
 *   auto-bill. Removing it detaches it from the Stripe customer, like the staff Remove button.
 *
 * Same security model as the rest of the portal (client-portal.ts): the client comes only from the
 * portal session, and every invoice must belong to that client.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { invoices, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { chosenAmountError } from "../../shared/deposit";
import { formatMinor, parseMinor, parseScaled } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import {
  cardLabel,
  clientUsesAutoBill,
  deleteSavedCard,
  getSavedCard,
  padPayerType,
  savedCardDto,
  storeSavedCard,
} from "../payments/saved-cards";
import { createTypedResource } from "../repositories/resources";
import type { SavedCardDetails } from "../stripe";
import {
  createStripeCheckoutSession,
  detachStripePaymentMethod,
  expireStripeCheckoutSession,
  getStripeCheckoutSession,
  stripeCheckoutLocale,
  toStripeAmount,
} from "../stripe";
import { clientDocumentLocale } from "../document-locale";
import { getBusinessProfile } from "../settings-store";
import { requirePortalAuth } from "./client-portal";
import { invoicePaymentChoices, oneAtATime } from "./public";
import {
  checkoutFailure,
  findInvoiceByToken,
  getStripeCheckoutConfig,
  getStripeConfig,
  isInvoiceDraft,
  isInvoicePayable,
  prefillEmail,
  publicBase,
  publicRateLimit,
  toNumber,
} from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Stripe allows 50 metadata keys; a few are used for the client and the count. */
export const MAX_PORTAL_INVOICES = 40;
export const PORTAL_CHECKOUT_KIND = "portal_invoices";

type InvoiceRow = typeof invoices.$inferSelect;

export const PortalCheckoutInput = z.object({
  invoices: z
    .array(
      z.object({
        token: z.string().min(1).max(200),
        amount: z
          .union([z.number(), z.string().max(40)])
          .optional()
          .nullable(),
      }),
    )
    .min(1)
    .max(MAX_PORTAL_INVOICES),
  email: z.unknown().optional(),
});

type Allocation = { inv: InvoiceRow; amountMinor: number };

/** Holds every key (sorted, so two callers can't wait on each other) while `fn` runs. */
function oneAtATimeAll<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  const run = (i: number): Promise<T> =>
    i >= sorted.length ? fn() : oneAtATime(sorted[i], () => run(i + 1));
  return run(0);
}

/** The signed-in client's invoices for these tokens, with the amount to pay on each, checked. */
function allocate(
  ctx: OpContext,
  clientSourceId: string,
  items: z.infer<typeof PortalCheckoutInput>["invoices"],
): Allocation[] {
  const seen = new Set<string>();
  return items.map((item) => {
    const inv = findInvoiceByToken(ctx, item.token);
    // Another client's invoice answers exactly like an unknown one; drafts aren't in the portal.
    if (!inv || inv.clientSourceId !== clientSourceId || isInvoiceDraft(inv))
      throw new OpError(404, "Invoice not found");
    if (seen.has(inv.sourceId))
      throw new OpError(400, "Each invoice can be selected once.", { code: "invalid_selection" });
    seen.add(inv.sourceId);
    if (!isInvoicePayable(inv))
      throw new OpError(409, `Invoice ${inv.invoiceNumber ?? ""} can't be paid online.`.trim(), {
        code: "not_payable",
      });
    const choices = invoicePaymentChoices(ctx, inv);
    let amountMinor = choices.outstandingMinor;
    if (item.amount !== undefined && item.amount !== null && item.amount !== "") {
      const requested = parseScaled(item.amount);
      const error =
        requested === null
          ? "Enter the amount to pay."
          : chosenAmountError(choices, Number(requested));
      if (error)
        throw new OpError(400, `Invoice ${inv.invoiceNumber ?? ""}: ${error}`, {
          code: "invalid_amount",
        });
      amountMinor = Number(requested);
    }
    return { inv, amountMinor };
  });
}

function currencyOf(ctx: OpContext, inv: InvoiceRow): string {
  return (inv.currencyCode || getBusinessProfile(ctx.db).currency || "USD").toUpperCase();
}

type StoredCheckout = {
  id: string;
  portal?: boolean;
  amount?: string;
  count?: number;
  save_card?: boolean;
};

function storedCheckout(inv: InvoiceRow): StoredCheckout | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const sc = isRecord(raw.stripe_checkout) ? raw.stripe_checkout : null;
  const id = sc ? stringOrNull(sc.id) : null;
  return id ? ({ ...sc, id } as StoredCheckout) : null;
}

/** POST /api/portal/checkout: one Stripe Checkout for several of the signed-in client's invoices. */
export const portalCheckout = defineOp({
  access: "public",
  input: PortalCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-checkout", 20);
    const { client } = requirePortalAuth(ctx);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", { code: "payment_unavailable" });
    // Checked before queueing, so a bad request never waits behind another.
    const first = allocate(ctx, client.sourceId, input.invoices);
    const keys = first.map((a) => a.inv.sourceId);
    return oneAtATimeAll(keys, async () => {
      // Read again: a click queued before this one may have changed the invoices.
      const allocations = allocate(ctx, client.sourceId, input.invoices);
      const currencies = new Set(allocations.map((a) => currencyOf(ctx, a.inv)));
      if (currencies.size > 1)
        throw new OpError(400, "Select invoices in one currency at a time.", {
          code: "mixed_currency",
        });
      const currency = [...currencies][0];
      const totalMinor = allocations.reduce((s, a) => s + a.amountMinor, 0);
      const saveCard = clientUsesAutoBill(ctx.db, client.sourceId);
      const { sqlite } = ctx;
      const recorded = (id: string) =>
        Boolean(
          sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(`session:${id}`),
        );

      try {
        // Checkouts made earlier for these invoices (here or on their own pages), not yet recorded.
        const priors = new Map<string, StoredCheckout[]>();
        for (const a of allocations) {
          const prior = storedCheckout(a.inv);
          if (!prior || recorded(prior.id)) continue;
          priors.set(prior.id, [...(priors.get(prior.id) ?? []), prior]);
        }
        for (const [id, stored] of priors) {
          const open = await getStripeCheckoutSession(stripe, id);
          const failed =
            open?.paymentStatus !== "paid" &&
            (open?.paymentIntentStatus === "requires_payment_method" ||
              open?.paymentIntentStatus === "canceled");
          if (open?.status === "complete" && !failed) {
            throw new OpError(
              409,
              "A payment for one of these invoices is already in progress. Refresh the page later to see it.",
              { code: "payment_in_progress" },
            );
          }
          if (open?.status !== "open") continue;
          // The same selection, amounts and card saving: send the client back to it.
          const same =
            priors.size === 1 &&
            stored.length === allocations.length &&
            allocations.every((a) => {
              const s = storedCheckout(a.inv);
              return (
                s?.id === id &&
                s.portal === true &&
                s.count === allocations.length &&
                s.amount === formatMinor(a.amountMinor) &&
                Boolean(s.save_card) === saveCard
              );
            }) &&
            open.url &&
            open.currency === currency.toLowerCase() &&
            open.amountTotal === toStripeAmount(toNumber(totalMinor), currency);
          if (same) return { ok: true as const, url: open.url!, checkoutUrl: open.url! };
          // Otherwise close it, so it can't be paid as well.
          await expireStripeCheckoutSession(stripe, id);
        }

        const profile = getBusinessProfile(ctx.db);
        const base = publicBase(ctx);
        const metadata: Record<string, string> = {
          freshbos_kind: PORTAL_CHECKOUT_KIND,
          client_source_id: client.sourceId,
          invoice_count: String(allocations.length),
          ...(saveCard ? { save_card: "1" } : {}),
        };
        allocations.forEach((a, i) => {
          metadata[`inv_${i}`] = `${formatMinor(a.amountMinor)}:${a.inv.sourceId}`;
        });
        const session = await createStripeCheckoutSession(stripe, {
          amount: toNumber(totalMinor),
          currency,
          productName: `Invoices${profile.name ? ` — ${profile.name}` : ""}`,
          lineItems: allocations.map((a) => ({
            name: `Invoice ${a.inv.invoiceNumber ?? ""}${profile.name ? ` — ${profile.name}` : ""}`.trim(),
            amount: toNumber(a.amountMinor),
          })),
          successUrl: `${base}/portal?checkout=success`,
          cancelUrl: `${base}/portal?checkout=cancelled`,
          customerEmail: prefillEmail(input.email) ?? prefillEmail(client.email),
          locale: stripeCheckoutLocale(clientDocumentLocale(ctx.db, client.sourceId)),
          metadata,
          ...(saveCard
            ? {
                saveCard: {
                  customerId: getSavedCard(ctx.db, client.sourceId)?.customerId ?? null,
                  payerType: padPayerType(ctx.db, client.sourceId),
                },
              }
            : {}),
        });
        // Each invoice points at the new Checkout, so its own Pay button won't start a second one.
        for (const a of allocations) {
          const latest = ctx.db
            .select({ rawJson: invoices.rawJson })
            .from(invoices)
            .where(eq(invoices.sourceId, a.inv.sourceId))
            .get()?.rawJson;
          const stripeCheckout: StoredCheckout = {
            id: session.id,
            portal: true,
            amount: formatMinor(a.amountMinor),
            count: allocations.length,
            ...(saveCard ? { save_card: true } : {}),
          };
          ctx.db
            .update(invoices)
            .set({
              rawJson: { ...(isRecord(latest) ? latest : {}), stripe_checkout: stripeCheckout },
            })
            .where(eq(invoices.sourceId, a.inv.sourceId))
            .run();
        }
        ctx.services.recordEvent("client_portal.checkout_started", "client-portal", {
          clientSourceId: client.sourceId,
          invoiceCount: allocations.length,
          amount: formatMinor(totalMinor),
          currencyCode: currency,
        });
        return { ok: true as const, url: session.url, checkoutUrl: session.url };
      } catch (err) {
        if (err instanceof OpError) throw err;
        throw checkoutFailure(ctx, err, { clientSourceId: client.sourceId });
      }
    });
  },
});

/** The invoices and amounts a portal Checkout paid, from its metadata. Null when malformed. */
export function portalAllocations(
  meta: Record<string, unknown>,
): Array<{ invoiceSourceId: string; amountMinor: number }> | null {
  const count = Number(meta.invoice_count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_PORTAL_INVOICES) return null;
  const out: Array<{ invoiceSourceId: string; amountMinor: number }> = [];
  for (let i = 0; i < count; i++) {
    const value = typeof meta[`inv_${i}`] === "string" ? (meta[`inv_${i}`] as string) : "";
    const sep = value.indexOf(":");
    if (sep <= 0) return null;
    const amountMinor = parseMinor(value.slice(0, sep));
    const invoiceSourceId = value.slice(sep + 1);
    if (!invoiceSourceId || !(amountMinor > 0)) return null;
    out.push({ invoiceSourceId, amountMinor });
  }
  return out;
}

/**
 * Records a paid portal Checkout: one payment (and one Stripe order) per invoice. The caller runs
 * it inside the webhook's transaction, after the once-only event marker.
 */
export function recordPortalInvoicesPayment(
  ctx: OpContext,
  args: {
    session: Record<string, any>;
    eventId: string | null;
    currency: string;
    amountMinor: number;
    savedCard: SavedCardDetails | null;
  },
) {
  const { db, services } = ctx;
  const { session, currency } = args;
  const meta = isRecord(session.metadata) ? session.metadata : {};
  const sessionId = String(session.id ?? "");
  const allocations = portalAllocations(meta);
  if (!allocations) throw new OpError(400, "Malformed portal payment metadata");
  const sum = allocations.reduce((s, a) => s + a.amountMinor, 0);
  if (sum !== args.amountMinor) {
    // Never happens for a Checkout Freshbos made; record what each invoice was charged, and say so.
    services.recordEvent("stripe.portal_amount_mismatch", "stripe-webhook", {
      checkoutSessionId: sessionId,
      charged: formatMinor(args.amountMinor),
      allocated: formatMinor(sum),
      currencyCode: currency,
    });
  }
  const profile = getBusinessProfile(db);
  const today = todayISO(profile.timezone);
  const chargeRef = String(session.payment_intent ?? sessionId);
  const rows = allocations.map((a) => {
    const inv = db.select().from(invoices).where(eq(invoices.sourceId, a.invoiceSourceId)).get();
    if (!inv) throw new OpError(404, "Invoice not found");
    return { inv, amountMinor: a.amountMinor };
  });
  const clientSourceId = stringOrNull(meta.client_source_id) ?? rows[0].inv.clientSourceId ?? null;
  rows.forEach(({ inv, amountMinor }, i) => {
    const amountText = formatMinor(amountMinor);
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: toNumber(amountMinor),
      currencyCode: currency,
      date: today,
      type: "Credit Card",
      gateway: "Stripe",
      transactionId: chargeRef,
      note: `Paid online with ${rows.length} invoice${rows.length === 1 ? "" : "s"} in the client portal (Stripe ${chargeRef})`,
    }) as Record<string, unknown>;
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `stripe-${sessionId}-${i}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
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
          event_id: args.eventId,
          // One Stripe charge paid several invoices: see refunds.ts.
          shared_charge: true,
          invoice_count: rows.length,
          charged_total: formatMinor(args.amountMinor),
        },
      })
      .onConflictDoNothing()
      .run();
    audit.created("payments", payment.sourceId);
    audit.record(services.recordEvent, "Stripe", "stripe-webhook");
    services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
      currencyCode: currency,
      portal: true,
    });
  });
  if (args.savedCard && clientSourceId) {
    storeSavedCard(db, clientSourceId, args.savedCard);
    services.recordEvent("clients.card_saved", "stripe-webhook", {
      clientSourceId,
      card: cardLabel(args.savedCard),
    });
  }
  return { ok: true as const, invoices: rows.length };
}

// ---------------------------------------------------------------------------
// Saved card
// ---------------------------------------------------------------------------

/** GET /api/portal/saved-card: the card saved for the signed-in client (brand, last 4, expiry). */
export const portalSavedCard = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-card", 60);
    const { client } = requirePortalAuth(ctx);
    const card = getSavedCard(ctx.db, client.sourceId);
    return {
      ok: true as const,
      data: card ? savedCardDto(card) : null,
      autoBill: clientUsesAutoBill(ctx.db, client.sourceId),
    };
  },
});

/** DELETE /api/portal/saved-card: the client removes their saved card (detached in Stripe too). */
export const portalRemoveSavedCard = defineOp({
  access: "public",
  run: async (ctx) => {
    publicRateLimit(ctx, "portal-card-remove", 10);
    const { client, session, role } = requirePortalAuth(ctx);
    // Turning off the client's automatic payments is for the client, not a team member they invited.
    if (role !== "holder")
      throw new OpError(403, "Only the account holder can remove the saved card.", {
        code: "not_account_holder",
      });
    const card = getSavedCard(ctx.db, client.sourceId);
    if (!card) throw new OpError(404, "No saved card");
    const stripe = getStripeConfig(ctx);
    if (stripe) {
      try {
        await detachStripePaymentMethod(stripe, card.paymentMethodId);
      } catch (err) {
        ctx.services.recordEvent("stripe.card_remove_failed", "client-portal", {
          clientSourceId: client.sourceId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        });
        throw new OpError(502, "The card couldn't be removed. Please try again later.", {
          code: "card_remove_failed",
        });
      }
    }
    // Only this card: a new one saved while Stripe answered stays.
    const current = getSavedCard(ctx.db, client.sourceId);
    if (current?.paymentMethodId === card.paymentMethodId) deleteSavedCard(ctx.db, client.sourceId);
    ctx.services.recordEvent("clients.card_removed", "client-portal", {
      clientSourceId: client.sourceId,
      card: cardLabel(card),
      removedBy: session.email,
      stripeDetached: Boolean(stripe),
    });
    return { ok: true as const };
  },
});

export const clientPortalPayOps = {
  "portal.checkout": portalCheckout,
  "portal.savedCard": portalSavedCard,
  "portal.removeSavedCard": portalRemoveSavedCard,
} as const;
