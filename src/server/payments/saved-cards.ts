/**
 * Saved payment methods and auto-bill (FreshBooks AutoPay).
 *
 * - A client's card or bank account is saved when they pay one of their invoices through Stripe
 *   Checkout while one of their recurring templates has auto-bill on (src/server/ops/public.ts asks
 *   Checkout to save it; the webhook in src/server/ops/stripe.ts stores it). It stays in Stripe:
 *   Freshbos keeps Stripe's customer and payment method IDs, the brand or bank, last 4 and expiry,
 *   and for a bank account the mandate it's debited under. One per client.
 * - Bank accounts: ACH (us_bank_account), Canadian pre-authorized debit (acss_debit) and SEPA Direct
 *   Debit (sepa_debit), whichever the owner turned on in their Stripe dashboard. A bank debit settles
 *   days later: the charge is "processing" until payment_intent.succeeded or payment_failed arrives,
 *   and the invoice stays pending (no pay link) until then. A mandate the client revokes
 *   (mandate.updated, inactive) removes the saved account.
 * - When a recurring template with auto-bill issues an invoice (src/server/recurring/recurring.ts),
 *   autoBillInvoice charges the saved method off-session. The payment is recorded by the webhook
 *   (payment_intent.succeeded), like Checkout payments. Until then the invoice's pay link is off
 *   (raw_json.autobill.status = "pending"), so the client can't pay it twice.
 * - A failed charge is retried once, 24 hours later, like FreshBooks (status "retrying", the client
 *   is emailed); when the retry fails too the invoice is declined (status "failed"): the owner and the
 *   client are emailed and the invoice goes out with the usual pay link. The owner can retry by hand
 *   (Retry payment). See ./autobill-retries.ts.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  autobillRetries,
  clientPaymentMethods,
  clients,
  invoices,
  recurringProfiles,
} from "../../db/schema";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { chargeSavedCard, isBankMethodType } from "../stripe";
import type { SavedCardDetails, StripeConfig } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type SavedCardRow = typeof clientPaymentMethods.$inferSelect;

export function getSavedCard(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): SavedCardRow | null {
  if (!clientSourceId) return null;
  return (
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
      .get() ?? null
  );
}

/**
 * Who a Canadian PAD mandate is with: "business" for a client with an organization name, "personal"
 * for an individual (a client with only a person's name).
 */
export function padPayerType(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): "personal" | "business" {
  if (!clientSourceId) return "business";
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  return client && !(client.organization ?? "").trim() ? "personal" : "business";
}

/** Saves (or replaces) the client's card. */
export function storeSavedCard(
  db: DatabaseClient,
  clientSourceId: string,
  card: SavedCardDetails,
): void {
  const now = new Date().toISOString();
  const values = {
    provider: "stripe",
    customerId: card.customerId,
    paymentMethodId: card.paymentMethodId,
    methodType: card.methodType ?? "card",
    brand: card.brand,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    bankName: card.bankName ?? null,
    mandateId: card.mandateId ?? null,
    updatedAt: now,
  };
  db.insert(clientPaymentMethods)
    .values({ clientSourceId, createdAt: now, ...values })
    .onConflictDoUpdate({
      target: clientPaymentMethods.clientSourceId,
      set: { ...values, createdAt: now },
    })
    .run();
}

export function deleteSavedCard(db: DatabaseClient, clientSourceId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
    .run();
}

/** Forgets a card that was removed in Stripe (payment_method.detached). */
export function forgetPaymentMethod(db: DatabaseClient, paymentMethodId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.paymentMethodId, paymentMethodId))
    .run();
}

/** Forgets a bank account whose mandate the client revoked (mandate.updated, inactive). */
export function forgetMandate(db: DatabaseClient, mandateId: string): SavedCardRow | null {
  const row =
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.mandateId, mandateId))
      .get() ?? null;
  if (row)
    db.delete(clientPaymentMethods)
      .where(eq(clientPaymentMethods.clientSourceId, row.clientSourceId))
      .run();
  return row;
}

export function savedCardDto(row: SavedCardRow) {
  const bank = isBankMethodType(row.methodType);
  return {
    /** "card" or "bank". */
    kind: bank ? ("bank" as const) : ("card" as const),
    methodType: row.methodType ?? "card",
    brand: bank ? "bank" : (row.brand ?? "card"),
    bankName: row.bankName ?? null,
    last4: row.last4 ?? "",
    expMonth: row.expMonth,
    expYear: row.expYear,
    label: cardLabel(row),
    savedAt: row.updatedAt,
  };
}

const BANK_KIND: Record<string, string> = {
  us_bank_account: "Bank account",
  acss_debit: "Bank account",
  sepa_debit: "SEPA account",
};

type LabelFields = Pick<SavedCardRow, "brand" | "last4"> & {
  methodType?: string | null;
  bankName?: string | null;
};

/** "Visa ending 4242", "Bank account ending 6789 (Acme Bank)". */
export function cardLabel(row: LabelFields): string {
  if (isBankMethodType(row.methodType)) {
    const kind = BANK_KIND[row.methodType ?? ""] ?? "Bank account";
    const base = row.last4 ? `${kind} ending ${row.last4}` : kind;
    return row.bankName ? `${base} (${row.bankName})` : base;
  }
  const brand = row.brand ? row.brand.charAt(0).toUpperCase() + row.brand.slice(1) : "Card";
  return row.last4 ? `${brand} ending ${row.last4}` : brand;
}

/** The payment type a charge of this saved method is recorded as. */
export function paymentTypeFor(methodType: string | null | undefined): string {
  if (methodType === "us_bank_account") return "ACH";
  if (isBankMethodType(methodType)) return "Bank Transfer";
  return "Credit Card";
}

/**
 * Whether Checkout should save this client's card: one of their recurring templates has auto-bill on
 * (active or paused, not completed or deleted).
 */
export function clientUsesAutoBill(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): boolean {
  if (!clientSourceId) return false;
  return db
    .select()
    .from(recurringProfiles)
    .where(
      and(
        eq(recurringProfiles.clientSourceId, clientSourceId),
        eq(recurringProfiles.autoBill, true),
      ),
    )
    .all()
    .some(
      (p) => (p.visibilityState ?? 0) === 0 && (p.status ?? "active").toLowerCase() !== "completed",
    );
}

export type AutoBillState = {
  /**
   * "pending": a charge is with Stripe (a bank debit stays here until it clears); "retrying": it
   * failed and is tried again at `retryAt`; "failed": declined, no more automatic tries; "paid".
   */
  status: "pending" | "paid" | "failed" | "retrying";
  paymentIntentId?: string | null;
  card?: string;
  /** "card" or "bank". */
  method?: "card" | "bank";
  message?: string;
  /** Which charge this is: 1 for the first, 2 for the first retry, ... */
  attempt?: number;
  retryAt?: string | null;
  at: string;
};

export function autoBillStateOf(inv: { rawJson: unknown }): AutoBillState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
}

/** An auto-bill charge is waiting for Stripe's webhook: the client must not be offered the pay link. */
export function isAutoBillPending(inv: { rawJson: unknown }): boolean {
  return autoBillStateOf(inv)?.status === "pending";
}

/** Updates the invoice's auto-bill state. A recorded payment ("paid") is never overwritten. */
export function setAutoBillState(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<AutoBillState, "at">,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const prev = isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
  if (prev?.status === "paid" && next.status !== "paid") return;
  const autobill: AutoBillState = { ...(prev ?? {}), ...next, at: new Date().toISOString() };
  if (next.status !== "retrying") autobill.retryAt = null;
  db.update(invoices)
    .set({ rawJson: { ...raw, autobill } })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();
}

// ---------------------------------------------------------------------------
// Failed charges: retry once after 24 hours, then decline (FreshBooks' rule)
// ---------------------------------------------------------------------------

/** FreshBooks retries a failed recurring payment once, within the next 24 hours. */
export const AUTOBILL_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
/** Charges made automatically per invoice: the first one and one retry. */
export const AUTOBILL_MAX_AUTOMATIC_ATTEMPTS = 2;

/** Failures a retry can't fix: the client must act (confirm with their bank, pay by link). */
const NOT_RETRYABLE = new Set(["authentication_required", "network_error"]);

/**
 * Records a failed charge. While automatic attempts are left (and a retry could help), schedules the
 * next one 24 hours later and emails the client; otherwise declines the invoice and tells the owner
 * and the client. Idempotent per attempt: a repeated webhook schedules and emails nothing new.
 */
export function recordAutoBillFailure(
  db: DatabaseClient,
  invoiceSourceId: string,
  failure: {
    attempt: number;
    paymentIntentId: string | null;
    code: string | null;
    message: string;
    card: string | null;
    method?: "card" | "bank";
    recordEvent?: RecordEvent;
    now?: Date;
  },
): "retrying" | "failed" {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return "failed";
  const now = failure.now ?? new Date();
  const retryable =
    failure.attempt < AUTOBILL_MAX_AUTOMATIC_ATTEMPTS && !NOT_RETRYABLE.has(failure.code ?? "");
  const base = {
    invoiceSourceId,
    invoiceNumber: inv.invoiceNumber,
    organization: inv.organization,
    card: failure.card,
    method: failure.method ?? "card",
    attempt: failure.attempt,
    attempted: true,
  };
  if (retryable) {
    const retryAt = new Date(now.getTime() + AUTOBILL_RETRY_DELAY_MS).toISOString();
    const nowIso = now.toISOString();
    const inserted = db
      .insert(autobillRetries)
      .values({
        invoiceSourceId,
        attempt: failure.attempt + 1,
        dueAt: retryAt,
        status: "scheduled",
        trigger: "schedule",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing()
      .run() as { changes?: number };
    setAutoBillState(db, invoiceSourceId, {
      status: "retrying",
      card: failure.card ?? undefined,
      paymentIntentId: failure.paymentIntentId,
      message: failure.message,
      attempt: failure.attempt,
      retryAt,
    });
    if ((inserted.changes ?? 1) > 0)
      failure.recordEvent?.("invoice.autobill_retrying", "autobill", {
        ...base,
        message: failure.message,
        reason: failure.message,
        retryAt,
      });
    return "retrying";
  }
  setAutoBillState(db, invoiceSourceId, {
    status: "failed",
    card: failure.card ?? undefined,
    paymentIntentId: failure.paymentIntentId,
    message: failure.message,
    attempt: failure.attempt,
  });
  failure.recordEvent?.("invoice.autobill_failed", "autobill", {
    ...base,
    reason: failure.message,
    message: failure.card ? `${failure.card} wasn't charged: ${failure.message}` : failure.message,
  });
  return "failed";
}

/** Stops the retries still scheduled for an invoice (it was paid). */
export function cancelScheduledRetries(db: DatabaseClient, invoiceSourceId: string): void {
  db.update(autobillRetries)
    .set({ status: "canceled", updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.status, "scheduled"),
      ),
    )
    .run();
}

export type AutoBillResult =
  | { status: "charging"; paymentIntentId: string; card: string }
  | { status: "failed"; message: string; card: string | null; retrying?: boolean }
  | { status: "skipped"; reason: "stripe-off" | "no-card" | "nothing-due" | "online-off" };

/** The idempotency key of a charge attempt: the first keeps the key earlier versions used. */
export function autoBillIdempotencyKey(invoiceSourceId: string, attempt: number): string {
  return attempt <= 1
    ? `freshbos-autobill-${invoiceSourceId}`
    : `freshbos-autobill-${invoiceSourceId}-attempt-${attempt}`;
}

/** Charges the client's saved card or bank account for what's due on an invoice. Never throws. */
export async function autoBillInvoice(
  db: DatabaseClient,
  stripe: StripeConfig | null,
  invoiceSourceId: string,
  opts: {
    recurringProfileSourceId?: string;
    recordEvent?: RecordEvent;
    /** 1 for the first charge; retries pass theirs (./autobill-retries.ts). */
    attempt?: number;
  } = {},
): Promise<AutoBillResult> {
  const attempt = Math.max(1, opts.attempt ?? 1);
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return { status: "skipped", reason: "nothing-due" };
  const notify = (message: string, card: string | null) =>
    opts.recordEvent?.("invoice.autobill_failed", "recurring", {
      invoiceSourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      card,
      attempt,
      message,
    });

  // Online payments turned off for this invoice (its settings panel): no card is charged for it either.
  const raw = inv.rawJson as Record<string, unknown> | null;
  if (raw && typeof raw === "object" && raw.onlinePaymentsEnabled === false)
    return { status: "skipped", reason: "online-off" };
  if (!stripe) {
    notify("Stripe isn't set up in Settings → Payments, so no card was charged.", null);
    return { status: "skipped", reason: "stripe-off" };
  }
  const card = getSavedCard(db, inv.clientSourceId);
  if (!card) {
    notify(
      "This client has no saved card or bank account yet. When they pay this invoice online, it's saved for next time.",
      null,
    );
    return { status: "skipped", reason: "no-card" };
  }
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : inv.amount;
  const amountMinor = parseMinor(outstanding ?? 0);
  if (amountMinor <= 0) return { status: "skipped", reason: "nothing-due" };

  const label = cardLabel(card);
  const method = isBankMethodType(card.methodType) ? ("bank" as const) : ("card" as const);
  const currency = (inv.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
  const amount = formatMinor(amountMinor);
  // Pending before the charge: Stripe's webhook can arrive before its answer to this request.
  setAutoBillState(db, invoiceSourceId, {
    status: "pending",
    card: label,
    method,
    attempt,
    paymentIntentId: null,
    message: undefined,
  });
  const charge = () =>
    chargeSavedCard(stripe, {
      amount,
      currency,
      customerId: card.customerId,
      paymentMethodId: card.paymentMethodId,
      methodType: card.methodType,
      mandateId: card.mandateId,
      description: `Invoice ${inv.invoiceNumber ?? invoiceSourceId}`,
      idempotencyKey: autoBillIdempotencyKey(invoiceSourceId, attempt),
      metadata: {
        freshbos_kind: "autobill",
        invoice_source_id: invoiceSourceId,
        autobill_attempt: String(attempt),
        payment_method_type: card.methodType ?? "card",
        ...(opts.recurringProfileSourceId
          ? { recurring_profile_source_id: opts.recurringProfileSourceId }
          : {}),
      },
    });
  // Stripe may have charged the card even when its answer didn't arrive. Asking again with the same
  // idempotency key returns that charge (or makes it once), so a lost answer isn't taken for a decline.
  let result = await charge();
  for (
    let tries = 1;
    tries < 3 && result.outcome === "failed" && result.code === "network_error";
    tries++
  ) {
    result = await charge();
  }
  if (result.outcome === "failed" && result.code === "network_error") {
    // Still no answer: the charge may have gone through. Keep the pay link off and let the owner check
    // Stripe; payment_intent.succeeded or payment_failed settles it when it arrives. Never retried
    // automatically, so it can't be charged twice.
    const message =
      "Stripe couldn't be reached, so it's not known yet whether the card was charged. Check the payment in Stripe before asking the client to pay.";
    notify(`${label}: ${message}`, label);
    return { status: "failed", message, card: label };
  }
  if (result.outcome === "started") {
    setAutoBillState(db, invoiceSourceId, {
      status: "pending",
      card: label,
      method,
      attempt,
      paymentIntentId: result.paymentIntentId,
    });
    return { status: "charging", paymentIntentId: result.paymentIntentId, card: label };
  }
  const message =
    result.code === "authentication_required"
      ? "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link."
      : result.message.replace(/^Stripe: /, "").slice(0, 300);
  const next = recordAutoBillFailure(db, invoiceSourceId, {
    attempt,
    paymentIntentId: result.paymentIntentId,
    code: result.code,
    message,
    card: label,
    method,
    recordEvent: opts.recordEvent,
  });
  return { status: "failed", message, card: label, retrying: next === "retrying" };
}
