/**
 * GET / DELETE /api/clients/:sourceId/saved-card: the client's saved card or bank account for
 * auto-bill (see src/server/payments/saved-cards.ts). Removing it detaches it from the Stripe
 * customer too.
 *
 * GET / POST /api/invoices/:sourceId/autopay: an invoice's automatic payment (charging, retrying,
 * declined) and Retry payment (owners and admins), see src/server/payments/autobill-retries.ts.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { autobillRetries, clients, invoices } from "../../db/schema";
import { retryAutoBillNow, RetryError } from "../payments/autobill-retries";
import {
  autoBillStateOf,
  cardLabel,
  clientUsesAutoBill,
  deleteSavedCard,
  getSavedCard,
  savedCardDto,
} from "../payments/saved-cards";
import { detachStripePaymentMethod } from "../stripe";
import { sessionOf } from "./domain-shared";
import { getStripeCheckoutConfig, getStripeConfig, getStripeStatus } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const SavedCardInput = z.object({ sourceId: z.string().min(1).max(200) });

function requireClient(ctx: OpContext, sourceId: string) {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client) throw new OpError(404, "Client not found");
  // 404, like the other client endpoints, when the client is outside the member's records.
  assertVisible(ctx, "clients", client);
}

export const get = defineOp({
  access: "session",
  input: SavedCardInput,
  run: (ctx, { sourceId }) => {
    requireClient(ctx, sourceId);
    const card = getSavedCard(ctx.db, sourceId);
    return {
      ok: true as const,
      data: card ? savedCardDto(card) : null,
      autoBill: {
        enabled: clientUsesAutoBill(ctx.db, sourceId),
        stripeReady: getStripeStatus(ctx).ready,
      },
    };
  },
});

export const remove = defineOp({
  access: "session",
  input: SavedCardInput,
  run: async (ctx, { sourceId }) => {
    // Removing a card turns off automatic billing for the client: owners and admins only.
    const role = sessionOf(ctx).member.role;
    if (role !== "owner" && role !== "admin")
      throw new OpError(403, "Only owners and admins can remove a saved card");
    requireClient(ctx, sourceId);
    const card = getSavedCard(ctx.db, sourceId);
    if (!card) throw new OpError(404, "No saved card");
    const stripe = getStripeConfig(ctx);
    if (stripe) {
      try {
        await detachStripePaymentMethod(stripe, card.paymentMethodId);
      } catch (err) {
        throw new OpError(
          502,
          err instanceof Error ? err.message : "Stripe couldn't remove the card",
        );
      }
    }
    deleteSavedCard(ctx.db, sourceId);
    ctx.services.recordEvent("clients.card_removed", "domain-api", {
      userSourceId: sessionOf(ctx).userSourceId,
      clientSourceId: sourceId,
      card: cardLabel(card),
      stripeDetached: Boolean(stripe),
    });
    return { ok: true as const };
  },
});

export const InvoiceAutoPayInput = z.object({ sourceId: z.string().min(1).max(200) });

function requireInvoice(ctx: OpContext, sourceId: string) {
  const inv = ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  if (!inv || (inv.visibilityState ?? 0) === 1) throw new OpError(404, "Invoice not found");
  assertVisible(ctx, "invoices", inv);
  return inv;
}

function autoPayDto(ctx: OpContext, sourceId: string) {
  const inv = requireInvoice(ctx, sourceId);
  const state = autoBillStateOf(inv);
  if (!state) return null;
  const scheduled = ctx.db
    .select()
    .from(autobillRetries)
    .where(
      and(eq(autobillRetries.invoiceSourceId, sourceId), eq(autobillRetries.status, "scheduled")),
    )
    .get();
  return {
    status: state.status,
    method: state.method ?? "card",
    paymentMethod: state.card ?? null,
    message: state.message ?? null,
    attempt: state.attempt ?? 1,
    retryAt: state.status === "retrying" ? (scheduled?.dueAt ?? state.retryAt ?? null) : null,
    at: state.at,
    canRetry: state.status === "failed" || state.status === "retrying",
  };
}

export const autoPay = defineOp({
  access: "session",
  input: InvoiceAutoPayInput,
  run: (ctx, { sourceId }) => ({ ok: true as const, data: autoPayDto(ctx, sourceId) }),
});

export const retryAutoPay = defineOp({
  access: "session",
  input: InvoiceAutoPayInput,
  run: async (ctx, { sourceId }) => {
    const role = sessionOf(ctx).member.role;
    if (role !== "owner" && role !== "admin")
      throw new OpError(403, "Only owners and admins can retry a payment");
    requireInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) throw new OpError(409, "Stripe isn't set up. Turn it on in Settings → Payments.");
    let outcome;
    try {
      outcome = await retryAutoBillNow(
        { db: ctx.db, sqlite: ctx.sqlite, stripe, recordEvent: ctx.services.recordEvent },
        sourceId,
      );
    } catch (err) {
      if (err instanceof RetryError) throw new OpError(err.status, err.message);
      throw new OpError(
        502,
        err instanceof Error ? err.message : "The payment couldn't be retried",
      );
    }
    ctx.services.recordEvent("invoice.autobill_retry_requested", "domain-api", {
      userSourceId: sessionOf(ctx).userSourceId,
      invoiceSourceId: sourceId,
      outcome: outcome.status === "charged" ? outcome.result.status : "skipped",
    });
    if (outcome.status === "skipped") throw new OpError(409, outcome.reason);
    return { ok: true as const, result: outcome.result, data: autoPayDto(ctx, sourceId) };
  },
});
