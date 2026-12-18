/**
 * Public client portal, checkout links and share links.
 *
 * The portal ops are `access: "public"`: a document is only reachable through its unguessable share
 * token, and every op is rate limited per client IP. Share-link ops need a session (and pass the
 * same RBAC check as the rest of the API).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  checkoutLinks,
  clients,
  estimateLines,
  estimates,
  files,
  invoiceLines,
  invoicePaymentOptions as invoicePaymentOptionsTable,
  invoices,
  payments,
  taxes,
} from "../../db/schema";
import {
  chosenAmountError,
  depositProgress,
  partialPaymentsAllowed,
  paymentChoices,
  requestedDepositMinor,
} from "../../shared/deposit";
import type { PaymentChoices } from "../../shared/deposit";
import type { InstallmentProgress } from "../../shared/payment-schedule";
import { formatMinor, parseMinor, parseScaled } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import { INLINE_SAFE_TYPES } from "../file-storage";
import {
  autoBillStateOf,
  clientUsesAutoBill,
  getSavedCard,
  isAutoBillPending,
  padPayerType,
} from "../payments/saved-cards";
import { listDocumentAttachments } from "../repositories/files";
import { invoiceLateFeeMinor, invoiceSchedule } from "../repositories/payment-schedule";
import type { AttachmentDocumentKind } from "../repositories/files";
import { getOrCreatePublicToken } from "../services/auth-store";
import type { PublicEntityType } from "../services/auth-store";
import { generateEstimatePdfBuffer, generateInvoicePdfBuffer } from "../services/pdf-service";
import { clientDocumentLocale } from "../document-locale";
import { loadDocumentLogo } from "../services/document-assets";
import {
  loadProposalImages,
  readProposalImage,
  storedProposalSections,
} from "../services/proposal-images";
import { normalizeProposalSections } from "../../shared/rich-text";
import { documentBrandFrom, resolveDocumentStyle } from "../../shared/document-style";
import { getBusinessProfile } from "../settings-store";
import {
  documentStyleFields,
  executeResourceAction,
  recomputeInvoiceBalances,
} from "../repositories/resources";
import {
  createStripeCheckoutSession,
  expireStripeCheckoutSession,
  getStripeCheckoutSession,
  stripeCheckoutLocale,
  toStripeAmount,
} from "../stripe";
import {
  billTo,
  checkoutFailure,
  checkoutLinkPricing,
  findEstimateByToken,
  findInvoiceByToken,
  findPublicCheckoutLink,
  getPayPalCheckoutConfig,
  getStripeCheckoutConfig,
  invoiceOutstandingMinor,
  isEstimateAcceptable,
  isInvoiceDraft,
  isEstimateSent,
  isInvoicePayable,
  isInvoiceSent,
  lineDto,
  money2,
  paymentInstructions,
  prefillEmail,
  publicBase,
  publicBusiness,
  publicRateLimit,
  settingsOf,
  toNumber,
  totalsFor,
} from "./public-shared";
import { readDocumentAttachment } from "./document-attachments";
import { canSeeClient } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const Token = z.string().min(1).max(200);
/** The client's email address, for prefilling Stripe Checkout; null when it isn't a usable address. */
function clientEmail(
  db: OpContext["db"],
  clientSourceId: string | null | undefined,
): string | null {
  if (!clientSourceId) return null;
  const row = db
    .select({ email: clients.email })
    .from(clients)
    .where(eq(clients.sourceId, clientSourceId))
    .get();
  return prefillEmail(row?.email?.trim());
}

export const TokenInput = z.object({ token: Token });
export const AttachmentTokenInput = TokenInput.extend({ fileSourceId: z.string().min(1).max(300) });
export const SlugInput = z.object({ slug: Token });

/** A binary body (PDF, image) for the route handler to wrap in a Response. */
export type BinaryResult = { bytes: Uint8Array; filename: string; mediaType: string };

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

// ---------------------------------------------------------------------------
// Share links (authenticated)
// ---------------------------------------------------------------------------

export const ShareLinkInput = z.object({
  kind: z.enum(["invoice", "estimate", "checkout_link"]),
  sourceId: z.string().min(1).max(200),
});

const SHARE_KINDS: Record<
  z.infer<typeof ShareLinkInput>["kind"],
  { table: typeof invoices | typeof estimates | typeof checkoutLinks; label: string; path: string }
> = {
  invoice: { table: invoices, label: "Invoice", path: "view/invoice" },
  estimate: { table: estimates, label: "Estimate", path: "view/estimate" },
  checkout_link: { table: checkoutLinks, label: "Checkout link", path: "checkout" },
};

export const shareLink = defineOp({
  access: "session",
  input: ShareLinkInput,
  run: (ctx, { kind, sourceId }) => {
    const spec = SHARE_KINDS[kind];
    const row = ctx.db
      .select({ sourceId: spec.table.sourceId })
      .from(spec.table)
      .where(eq(spec.table.sourceId, sourceId))
      .get();
    if (!row) throw new OpError(404, `${spec.label} not found`);
    // Client Access: no share link for a document of a client the member can't see.
    if (kind !== "checkout_link") {
      const doc = ctx.sqlite
        .prepare(`SELECT client_source_id AS id FROM ${kind}s WHERE source_id = ?`)
        .get(row.sourceId) as { id: string | null } | undefined;
      if (!canSeeClient(ctx, doc?.id ?? null)) throw new OpError(404, `${spec.label} not found`);
    }
    const token = getOrCreatePublicToken(ctx.sqlite, kind satisfies PublicEntityType, row.sourceId);
    return { ok: true as const, url: `${publicBase(ctx)}/${spec.path}/${token}`, token };
  },
});

/**
 * The document's attachments as the client sees them: names and sizes, with a download URL that
 * only works with the share token.
 */
function publicAttachments(
  ctx: Pick<OpContext, "db">,
  kind: AttachmentDocumentKind,
  sourceId: string,
  token: string,
) {
  return listDocumentAttachments(ctx.db, kind, sourceId).map((a) => ({
    id: a.fileSourceId,
    filename: a.filename,
    mediaType: a.mediaType,
    byteLength: a.byteLength,
    url: `/api/public/${kind}s/${encodeURIComponent(token)}/attachments/${encodeURIComponent(a.fileSourceId)}`,
  }));
}

// ---------------------------------------------------------------------------
// Public business logo
// ---------------------------------------------------------------------------

export const logo = defineOp({
  access: "public",
  run: async (ctx): Promise<BinaryResult> => {
    publicRateLimit(ctx, "logo", 300);
    const logoId = stringOrNull(settingsOf(ctx).business?.logoFileSourceId);
    if (!logoId) throw new OpError(404, "No logo configured");
    const row = ctx.db.select().from(files).where(eq(files.sourceId, logoId)).get();
    const mediaType = row?.mediaType === "image/jpg" ? "image/jpeg" : (row?.mediaType ?? "");
    if (!row?.localPath || !mediaType.startsWith("image/") || !INLINE_SAFE_TYPES.has(mediaType)) {
      throw new OpError(404, "No logo configured");
    }
    const obj = await ctx.storage.get(row.localPath);
    if (!obj) throw new OpError(404, "Logo file missing");
    return { bytes: await readAll(obj.body), mediaType, filename: row.originalFilename ?? "logo" };
  },
});

// ---------------------------------------------------------------------------
// Public invoice portal
// ---------------------------------------------------------------------------

export const getInvoice = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "doc");
    const { db } = ctx;
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    const lines = db
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceSourceId, inv.sourceId))
      .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
      .all();
    const invPayments = db
      .select()
      .from(payments)
      .where(
        and(eq(payments.invoiceSourceId, inv.sourceId), sql`${payments.visibilityState} IS NOT 1`),
      )
      .all();
    const payable = isInvoicePayable(inv);
    const stripeAvailable = Boolean(getStripeCheckoutConfig(ctx)) && payable;
    const paypalAvailable = Boolean(getPayPalCheckoutConfig(ctx)) && payable;
    const onlinePaymentAvailable = stripeAvailable || paypalAvailable;
    const choices = invoicePaymentChoices(ctx, inv);
    const schedule = invoiceSchedule(db, inv);
    return {
      ok: true as const,
      data: {
        token,
        invoice: {
          token,
          invoiceNumber: inv.invoiceNumber ?? "",
          status: inv.v3Status ?? inv.displayStatus ?? inv.status ?? "",
          paymentStatus: inv.paymentStatus ?? "",
          createDate: inv.createDate ?? "",
          dueDate: inv.dueDate ?? "",
          datePaid: inv.datePaid ?? null,
          currencyCode: inv.currencyCode ?? getBusinessProfile(db).currency,
          description: inv.description ?? "",
          notes: inv.notes ?? "",
          terms: inv.terms ?? "",
          poNumber: inv.poNumber ?? "",
          discountValue: inv.discountValue ?? "0",
          discountTotal: inv.discountTotal ?? "0",
          ...publicDeposit(inv.rawJson, inv),
          amount: inv.amount ?? "0",
          paidAmount: inv.paidAmount ?? "0",
          outstanding: formatMinor(invoiceOutstandingMinor(inv)),
          // The style it's shown with: the editor's choice for this document over Settings → Brand Appearance.
          style: {
            ...resolveDocumentStyle(inv.rawJson, documentBrandFrom(settingsOf(ctx))),
            styleOverride: true,
          },
          ...billTo(inv),
        },
        lines: lines.map(lineDto),
        totals: totalsFor(lines, inv.discountTotal, inv.amount),
        payments: invPayments.map((p) => ({
          date: p.date ?? "",
          amount: p.amount ?? "0",
          type: p.type ?? "",
          currencyCode: p.currencyCode ?? "",
        })),
        business: publicBusiness(ctx),
        onlinePayment: {
          available: onlinePaymentAvailable,
          provider: stripeAvailable
            ? ("stripe" as const)
            : paypalAvailable
              ? ("paypal" as const)
              : null,
          // The client chooses between them when both are on (FreshBooks: card or PayPal).
          providers: [
            ...(stripeAvailable ? (["stripe"] as const) : []),
            ...(paypalAvailable ? (["paypal"] as const) : []),
          ],
        },
        checkoutEnabled: onlinePaymentAvailable,
        // Settings → Payment Options (tips; partial payments with this invoice's own override), and what the
        // client may pay: the deposit still due, the balance, or (partial payments on) an amount between.
        paymentOptions: {
          ...invoicePaymentOptions(ctx),
          allowPartialPayments: choices.allowPartial,
          minimum: formatMinor(choices.minimumMinor),
          outstanding: formatMinor(choices.outstandingMinor),
          deposit: publicDepositStatus(choices),
          // A payment schedule's next installment (FreshBooks: the client pays it, or the whole balance).
          installment: choices.installment
            ? {
                position: choices.installment.position,
                count: choices.installment.count,
                dueDate: choices.installment.dueDate,
                due: formatMinor(choices.installment.dueMinor),
              }
            : null,
        },
        // The installments and how far each is paid, for the "Payment Schedule" table.
        paymentSchedule: schedule ? publicSchedule(schedule.installments) : null,
        // "Visa ending 4242" while the saved card is being charged (auto-bill), so the portal can say so.
        autoBillCharging: isAutoBillPending(inv)
          ? (autoBillStateOf(inv)?.card ?? "saved card")
          : null,
        // "bank" while a saved bank account is debited: it takes days to clear.
        autoBillMethod: isAutoBillPending(inv) ? (autoBillStateOf(inv)?.method ?? "card") : null,
        paymentInstructions: paymentInstructions(ctx, inv.terms),
        pdfUrl: `/api/public/invoices/${encodeURIComponent(token)}/pdf`,
        // The client's language and locale: the portal shows the document the way the PDF does.
        documentLocale: clientDocumentLocale(db, inv.clientSourceId),
        attachments: publicAttachments(ctx, "invoice", inv.sourceId, token),
      },
    };
  },
});

export const invoicePdf = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "pdf", 30);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    const bytes = generateInvoicePdfBuffer(ctx.db, inv.sourceId, {
      logo: await loadDocumentLogo(ctx.db, ctx.storage),
    });
    if (!bytes) throw new OpError(404, "Invoice not found");
    return {
      bytes: new Uint8Array(bytes),
      filename: `Invoice-${inv.invoiceNumber || "document"}.pdf`,
      mediaType: "application/pdf",
    };
  },
});

/** GET /api/public/invoices/:token/attachments/:fileSourceId: one of the invoice's attachments. */
export const invoiceAttachment = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 60);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    return readDocumentAttachment(ctx, "invoice", inv.sourceId, fileSourceId);
  },
});

export const invoiceViewed = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "viewed", 30);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    if (isInvoiceSent(inv)) {
      const rawObj = isRecord(inv.rawJson) ? inv.rawJson : {};
      ctx.db
        .update(invoices)
        .set({
          displayStatus: "viewed",
          rawJson: {
            ...rawObj,
            display_status: "viewed",
            last_viewed_at: new Date().toISOString(),
          },
        })
        .where(eq(invoices.sourceId, inv.sourceId))
        .run();
      // Derive v3Status/status from the payments and due date: a viewed invoice can still be overdue or partly paid.
      recomputeInvoiceBalances(ctx.db, inv.sourceId);
      ctx.services.recordEvent("invoice.viewed", "public-portal", {
        invoiceSourceId: inv.sourceId,
        invoiceNumber: inv.invoiceNumber,
        organization: inv.organization,
      });
    }
    return { ok: true as const };
  },
});

/** The deposit a document requests (the editor's fields, else a FreshBooks import's), for the share page. */
function publicDeposit(
  rawJson: unknown,
  columns: { depositPercentage?: string | null; depositAmount?: string | null } = {},
) {
  const raw = isRecord(rawJson) ? rawJson : {};
  const value = (v: unknown) => Number(isRecord(v) ? v.amount : v) || 0;
  const percent = value(
    raw.depositPercent ??
      raw.deposit_percentage ??
      raw.deposit_percent ??
      columns.depositPercentage,
  );
  const amount = value(raw.depositAmount ?? raw.deposit_amount ?? columns.depositAmount);
  return {
    depositPercent: percent > 0 ? percent : null,
    depositAmount: amount > 0 ? amount.toFixed(2) : null,
  };
}

type InvoiceRow = typeof invoices.$inferSelect;

/** A FreshBooks import's per-invoice "allow partial payments", from its payment options. */
function importedPartialSetting(ctx: OpContext, invoiceSourceId: string): unknown {
  const row = ctx.db
    .select({ rawJson: invoicePaymentOptionsTable.rawJson })
    .from(invoicePaymentOptionsTable)
    .where(eq(invoicePaymentOptionsTable.invoiceSourceId, invoiceSourceId))
    .get();
  return isRecord(row?.rawJson) ? row.rawJson.allow_partial_payments : undefined;
}

/** What a client may pay on this invoice: its balance, the deposit still due, and whether partial payments are on. */
export function invoicePaymentChoices(ctx: OpContext, inv: InvoiceRow): PaymentChoices {
  // A percentage deposit is of the total without late fees: a late fee never raises the deposit.
  const totalMinor = parseMinor(inv.amount) - invoiceLateFeeMinor(ctx.db, inv.sourceId);
  // A payment schedule takes the deposit's place: its next installment is what's due now.
  const schedule = invoiceSchedule(ctx.db, inv);
  const deposit = schedule
    ? { amountMinor: 0 }
    : requestedDepositMinor(inv.rawJson, totalMinor, inv);
  return paymentChoices({
    outstandingMinor: invoiceOutstandingMinor(inv),
    paidMinor: parseMinor(inv.paidAmount ?? 0),
    depositMinor: deposit.amountMinor,
    installment: schedule?.next
      ? {
          dueMinor: schedule.next.dueMinor,
          position: schedule.next.position,
          count: schedule.installments.length,
          dueDate: schedule.next.dueDate,
        }
      : null,
    allowPartial: partialPaymentsAllowed(
      inv.rawJson,
      settingsOf(ctx)["payment-options"]?.allowPartial,
      importedPartialSetting(ctx, inv.sourceId),
    ),
  });
}

/** A payment schedule's installments for the portal and the PDF: amounts as decimal strings. */
export function publicSchedule(installments: InstallmentProgress[]) {
  return installments.map((i) => ({
    position: i.position,
    dueDate: i.dueDate,
    amount: formatMinor(i.amountMinor),
    paid: formatMinor(i.paidMinor),
    due: formatMinor(i.dueMinor),
    status: i.status,
  }));
}

/** The deposit's status for the portal ("due", "partial", "paid"), or null when none is requested. */
function publicDepositStatus(
  choices: Pick<PaymentChoices, "depositMinor" | "depositDueMinor" | "depositStatus">,
) {
  if (choices.depositStatus === "none") return null;
  return {
    amount: formatMinor(choices.depositMinor),
    due: formatMinor(choices.depositDueMinor),
    status: choices.depositStatus,
  };
}

export const InvoiceCheckoutInput = TokenInput.extend({
  amount: z.union([z.number(), z.string().max(40)]).optional(),
  tipAmount: z
    .union([z.number(), z.string().max(40)])
    .nullable()
    .optional(),
  email: z.unknown().optional(),
});

/**
 * Settings → Payment Options, as the client portal sees them: whether a client may pay part of the
 * balance (FreshBooks "partial payments") and add a tip on top of what's due.
 */
export function invoicePaymentOptions(ctx: Pick<OpContext, "db">) {
  const options = settingsOf(ctx)["payment-options"];
  return {
    allowPartialPayments: Boolean(options?.allowPartial),
    allowTips: Boolean(options?.allowTips),
  };
}

/** Runs one Pay click at a time per invoice, so a double click or a second tab sees the Checkout the first one made. */
const checkoutQueue = new Map<string, Promise<unknown>>();
export function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (checkoutQueue.get(key) ?? Promise.resolve()).then(fn, fn);
  const done = next.catch(() => undefined);
  checkoutQueue.set(key, done);
  void done.then(() => {
    if (checkoutQueue.get(key) === done) checkoutQueue.delete(key);
  });
  return next;
}

/** POST /api/public/invoices/:token/checkout (and /pay): starts a Stripe Checkout session, or reuses the open one. */
export const invoiceCheckout = defineOp({
  access: "public",
  input: InvoiceCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const found = findInvoiceByToken(ctx, input.token);
    if (!found) throw new OpError(404, "Invoice not found");
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) {
      throw new OpError(501, "Online payment is not available for this invoice.", {
        code: "payment_unavailable",
        paymentInstructions: paymentInstructions(ctx, found.terms),
      });
    }
    return oneAtATime(found.sourceId, () => startInvoiceCheckout(ctx, input, stripe));
  },
});

/**
 * What a Pay click charges: the balance, the deposit or installment due, or (partial payments on) the
 * amount entered, plus a tip when tips are on. Shared by Stripe Checkout and PayPal.
 */
export function resolveInvoicePayAmount(
  ctx: OpContext,
  inv: InvoiceRow,
  input: { amount?: number | string; tipAmount?: number | string | null },
): { amountMinor: number; tipMinor: number; chargeMinor: number } {
  const paymentOptions = invoicePaymentOptions(ctx);
  const choices = invoicePaymentChoices(ctx, inv);
  let amountMinor = choices.outstandingMinor;
  if (input.amount !== undefined && input.amount !== "") {
    // The whole balance, the deposit still due, or (partial payments on) an amount from the minimum up.
    const requested = parseScaled(input.amount);
    const error =
      requested === null
        ? "Enter the amount to pay."
        : chosenAmountError(choices, Number(requested));
    if (error) throw new OpError(400, error, { code: "invalid_amount" });
    amountMinor = Number(requested);
  }
  // Settings → Payment Options → tips: added on top and recorded as Other Income (Tips).
  let tipMinor = 0;
  if (
    paymentOptions.allowTips &&
    input.tipAmount !== undefined &&
    input.tipAmount !== null &&
    input.tipAmount !== ""
  ) {
    const tip = Number(input.tipAmount);
    if (!Number.isFinite(tip) || tip < 0 || tip > 1_000_000)
      throw new OpError(400, "Invalid tip amount", { code: "invalid_tip" });
    tipMinor = parseMinor(input.tipAmount);
  }
  return { amountMinor, tipMinor, chargeMinor: amountMinor + tipMinor };
}

async function startInvoiceCheckout(
  ctx: OpContext,
  input: z.infer<typeof InvoiceCheckoutInput>,
  stripe: NonNullable<ReturnType<typeof getStripeCheckoutConfig>>,
) {
  const { db, sqlite } = ctx;
  // Read again: the click queued before this one may have changed it.
  const inv = findInvoiceByToken(ctx, input.token);
  if (!inv) throw new OpError(404, "Invoice not found");
  if (!isInvoicePayable(inv))
    throw new OpError(409, "This invoice cannot be paid online.", { code: "not_payable" });
  const { amountMinor, tipMinor, chargeMinor } = resolveInvoicePayAmount(ctx, inv, input);
  const base = publicBase(ctx);
  const profile = getBusinessProfile(db);
  const currency = (inv.currencyCode || profile.currency).toUpperCase();
  const encoded = encodeURIComponent(input.token);
  // Auto-bill clients: Stripe saves the card for the next recurring invoice.
  const saveCard = clientUsesAutoBill(db, inv.clientSourceId);
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const prior = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  // A Checkout made before auto-bill was turned on (or off) doesn't match: make a new one.
  const priorSavesCard = isRecord(raw.stripe_checkout) && raw.stripe_checkout.save_card === true;
  // Read with the invoice, before any await: a payment recorded meanwhile is then already in the amount above.
  const priorRecorded = prior
    ? Boolean(
        sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(`session:${prior}`),
      )
    : false;
  try {
    // A Checkout made earlier for this invoice can still be paid: reuse it, or expire it before making another.
    if (prior && !priorRecorded) {
      const open = await getStripeCheckoutSession(stripe, prior);
      // Completed but not recorded: paid, or a bank debit still clearing. A failed debit goes back to
      // requires_payment_method (or canceled), and then the client may try again.
      const failed =
        open?.paymentStatus !== "paid" &&
        (open?.paymentIntentStatus === "requires_payment_method" ||
          open?.paymentIntentStatus === "canceled");
      if (open?.status === "complete" && !failed) {
        throw new OpError(
          409,
          "A payment for this invoice is already in progress. Refresh the page later to see it.",
          { code: "payment_in_progress" },
        );
      }
      if (open?.status === "open") {
        if (
          priorSavesCard === saveCard &&
          open.url &&
          open.currency === currency.toLowerCase() &&
          open.amountTotal === toStripeAmount(toNumber(chargeMinor), currency)
        ) {
          return { ok: true as const, url: open.url, checkoutUrl: open.url };
        }
        await expireStripeCheckoutSession(stripe, prior);
      }
    }
    const session = await createStripeCheckoutSession(stripe, {
      amount: toNumber(chargeMinor),
      currency,
      productName:
        `Invoice ${inv.invoiceNumber ?? ""}${profile.name ? ` — ${profile.name}` : ""}${tipMinor > 0 ? " (with tip)" : ""}`.trim(),
      successUrl: `${base}/view/invoice/${encoded}?checkout=success`,
      cancelUrl: `${base}/view/invoice/${encoded}?checkout=cancelled`,
      // The address the client typed, else the client's own (FreshBooks fills in the client's email).
      customerEmail: prefillEmail(input.email) ?? clientEmail(db, inv.clientSourceId),
      locale: stripeCheckoutLocale(clientDocumentLocale(db, inv.clientSourceId)),
      metadata: {
        freshbos_kind: "invoice",
        invoice_source_id: inv.sourceId,
        ...(tipMinor > 0 ? { tip_amount: formatMinor(tipMinor) } : {}),
        ...(saveCard ? { save_card: "1" } : {}),
      },
      ...(saveCard
        ? {
            saveCard: {
              customerId: getSavedCard(db, inv.clientSourceId)?.customerId ?? null,
              payerType: padPayerType(db, inv.clientSourceId),
            },
          }
        : {}),
    });
    // Read raw JSON again so an edit saved while Stripe answered isn't overwritten.
    const latest = db
      .select({ rawJson: invoices.rawJson })
      .from(invoices)
      .where(eq(invoices.sourceId, inv.sourceId))
      .get()?.rawJson;
    db.update(invoices)
      .set({
        rawJson: {
          ...(isRecord(latest) ? latest : {}),
          stripe_checkout: { id: session.id, ...(saveCard ? { save_card: true } : {}) },
        },
      })
      .where(eq(invoices.sourceId, inv.sourceId))
      .run();
    return { ok: true as const, url: session.url, checkoutUrl: session.url };
  } catch (err) {
    if (err instanceof OpError) throw err;
    throw checkoutFailure(ctx, err, { invoiceSourceId: inv.sourceId });
  }
}

// ---------------------------------------------------------------------------
// Public estimate portal
// ---------------------------------------------------------------------------

export const getEstimate = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "doc");
    const { db } = ctx;
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    const lines = db
      .select()
      .from(estimateLines)
      .where(eq(estimateLines.estimateSourceId, est.sourceId))
      .orderBy(asc(estimateLines.position), asc(estimateLines.id))
      .all();
    const raw = isRecord(est.rawJson) ? est.rawJson : {};
    const signature = isRecord(raw.signature) ? raw.signature : null;
    const deposit = estimateDeposit(ctx, est);
    return {
      ok: true as const,
      data: {
        token,
        estimate: {
          token,
          estimateNumber: est.estimateNumber ?? "",
          status: est.uiStatus ?? est.displayStatus ?? est.status ?? "",
          accepted: Boolean(est.accepted),
          acceptable: isEstimateAcceptable(est),
          createDate: est.createDate ?? "",
          currencyCode: est.currencyCode ?? getBusinessProfile(db).currency,
          description: est.description ?? "",
          notes: est.notes ?? "",
          terms: est.terms ?? "",
          poNumber: est.poNumber ?? "",
          discountValue: est.discountValue ?? "0",
          discountTotal: est.discountTotal ?? "0",
          ...publicDeposit(est.rawJson),
          amount: est.amount ?? "0",
          isProposal: Boolean(est.isProposal),
          // Sanitised again on the way out; images are served by the estimateImage op below.
          proposalSections: normalizeProposalSections(storedProposalSections(est)),
          acceptedBy: signature
            ? { name: String(signature.name ?? ""), acceptedAt: String(signature.acceptedAt ?? "") }
            : null,
          style: {
            ...resolveDocumentStyle(raw, documentBrandFrom(settingsOf(ctx))),
            styleOverride: true,
          },
          ...billTo(est),
        },
        lines: lines.map(lineDto),
        totals: totalsFor(lines, est.discountTotal, est.amount),
        business: publicBusiness(ctx),
        // The deposit the client pays once they accept (FreshBooks: "Deposit Due"), and the invoice it went to.
        deposit,
        pdfUrl: `/api/public/estimates/${encodeURIComponent(token)}/pdf`,
        documentLocale: clientDocumentLocale(db, est.clientSourceId),
        attachments: publicAttachments(ctx, "estimate", est.sourceId, token),
      },
    };
  },
});

type EstimateRow = typeof estimates.$inferSelect;

/** The live invoice an estimate was converted to, if any. */
function invoiceFromEstimate(ctx: OpContext, estimateSourceId: string): InvoiceRow | undefined {
  return ctx.db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.estimateSourceId, estimateSourceId),
        sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
      ),
    )
    .get();
}

/** An estimate's deposit for the portal: what it asks for, its status, and whether the client can pay it now. */
function estimateDeposit(ctx: OpContext, est: EstimateRow) {
  const { amountMinor } = requestedDepositMinor(est.rawJson, parseMinor(est.amount));
  if (amountMinor <= 0) return null;
  const accepted = Boolean(est.accepted);
  const inv = invoiceFromEstimate(ctx, est.sourceId);
  const stripe = Boolean(getStripeCheckoutConfig(ctx));
  if (inv) {
    // Converted: the invoice holds the deposit and its payments.
    const choices = invoicePaymentChoices(ctx, inv);
    const payable = stripe && isInvoicePayable(inv) && accepted;
    return {
      amount: formatMinor(choices.depositMinor || amountMinor),
      due: formatMinor(choices.depositDueMinor),
      status: choices.depositStatus === "none" ? ("due" as const) : choices.depositStatus,
      payable: payable && choices.depositDueMinor > 0,
      // A draft invoice isn't the client's to see yet.
      invoiceUrl: isInvoiceDraft(inv)
        ? null
        : `${publicBase(ctx)}/view/invoice/${getOrCreatePublicToken(ctx.sqlite, "invoice", inv.sourceId)}`,
    };
  }
  const { dueMinor, status } = depositProgress(amountMinor, 0);
  return {
    amount: formatMinor(amountMinor),
    due: formatMinor(dueMinor),
    status,
    // Payable once accepted, while the estimate isn't archived or deleted.
    payable: stripe && accepted && (est.visibilityState ?? 0) === 0,
    invoiceUrl: null,
  };
}

export const EstimateCheckoutInput = TokenInput.extend({
  /** "deposit" pays the deposit still due; "full" pays the whole balance. */
  pay: z.enum(["deposit", "full"]).optional(),
  email: z.unknown().optional(),
});

/**
 * POST /api/public/estimates/:token/checkout: pays an accepted estimate's deposit (or all of it). Like FreshBooks,
 * the estimate becomes an invoice (sent to the client) and the payment is recorded on that invoice, so the rest
 * of the balance is then due on it as usual.
 */
export const estimateCheckout = defineOp({
  access: "public",
  input: EstimateCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const found = findEstimateByToken(ctx, input.token);
    if (!found) throw new OpError(404, "Estimate not found");
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) {
      throw new OpError(501, "Online payment is not available for this estimate.", {
        code: "payment_unavailable",
        paymentInstructions: paymentInstructions(ctx, found.terms),
      });
    }
    const invoiceToken = await oneAtATime(`estimate:${found.sourceId}`, async () =>
      invoiceForEstimatePayment(ctx, input.token),
    );
    const inv = findInvoiceByToken(ctx, invoiceToken);
    if (!inv) throw new OpError(404, "Invoice not found");
    const choices = invoicePaymentChoices(ctx, inv);
    const amount =
      input.pay === "full" || choices.depositDueMinor <= 0
        ? undefined
        : formatMinor(choices.depositDueMinor);
    const result = await oneAtATime(inv.sourceId, () =>
      startInvoiceCheckout(ctx, { token: invoiceToken, amount, email: input.email }, stripe),
    );
    return {
      ...result,
      invoiceUrl: `${publicBase(ctx)}/view/invoice/${encodeURIComponent(invoiceToken)}`,
    };
  },
});

/** The share token of the invoice an accepted estimate's payment goes to, converting the estimate if needed. */
async function invoiceForEstimatePayment(ctx: OpContext, token: string): Promise<string> {
  const est = findEstimateByToken(ctx, token);
  if (!est) throw new OpError(404, "Estimate not found");
  if (!est.accepted) throw new OpError(409, "Accept the estimate before paying its deposit.");
  if ((est.visibilityState ?? 0) !== 0)
    throw new OpError(409, "This estimate can no longer be paid online.", { code: "not_payable" });
  if (requestedDepositMinor(est.rawJson, parseMinor(est.amount)).amountMinor <= 0)
    throw new OpError(409, "This estimate doesn't ask for a deposit.");
  let inv = invoiceFromEstimate(ctx, est.sourceId);
  if (!inv) {
    const converted = (await executeResourceAction(
      ctx.db,
      "estimates",
      est.sourceId,
      "convert_to_invoice",
    )) as { ok: boolean; invoiceSourceId?: string; error?: string };
    if (!converted.ok || !converted.invoiceSourceId)
      throw new OpError(409, converted.error ?? "This estimate can't be paid online.", {
        code: "not_payable",
      });
    // The client is paying it now, so it is sent, not a draft.
    await executeResourceAction(ctx.db, "invoices", converted.invoiceSourceId, "mark_sent");
    inv = invoiceFromEstimate(ctx, est.sourceId);
  }
  if (!inv || !isInvoicePayable(inv))
    throw new OpError(409, "This estimate's invoice can't be paid online.", {
      code: "not_payable",
    });
  return getOrCreatePublicToken(ctx.sqlite, "invoice", inv.sourceId);
}

export const estimatePdf = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "pdf", 30);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    const bytes = generateEstimatePdfBuffer(ctx.db, est.sourceId, {
      logo: await loadDocumentLogo(ctx.db, ctx.storage),
      proposalImages: await loadProposalImages(ctx.db, ctx.storage, est.sourceId),
    });
    if (!bytes) throw new OpError(404, "Estimate not found");
    return {
      bytes: new Uint8Array(bytes),
      filename: `Estimate-${est.estimateNumber || "document"}.pdf`,
      mediaType: "application/pdf",
    };
  },
});

/** GET /api/public/estimates/:token/attachments/:fileSourceId: one of the estimate's attachments. */
export const estimateAttachment = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 60);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    return readDocumentAttachment(ctx, "estimate", est.sourceId, fileSourceId);
  },
});

/**
 * GET /api/public/estimates/:token/images/:fileSourceId: an image shown in the proposal's sections.
 * Only files the sections refer to are served.
 */
export const estimateImage = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: async (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 120);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    const found = await readProposalImage(ctx.db, ctx.storage, est, fileSourceId);
    if (!found) throw new OpError(404, "Image not found");
    return found;
  },
});

export const estimateViewed = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "viewed", 30);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    if (!est.accepted && isEstimateSent(est)) {
      const rawObj = isRecord(est.rawJson) ? est.rawJson : {};
      ctx.db
        .update(estimates)
        .set({
          displayStatus: "viewed",
          uiStatus: "viewed",
          rawJson: {
            ...rawObj,
            display_status: "viewed",
            ui_status: "viewed",
            last_viewed_at: new Date().toISOString(),
          },
        })
        .where(eq(estimates.sourceId, est.sourceId))
        .run();
      ctx.services.recordEvent("estimate.viewed", "public-portal", {
        estimateSourceId: est.sourceId,
        estimateNumber: est.estimateNumber,
        organization: est.organization,
      });
    }
    return { ok: true as const };
  },
});

export const EstimateAcceptInput = TokenInput.extend({
  signerName: z.unknown().optional(),
  /** Older clients sent `signatureName`. */
  signatureName: z.unknown().optional(),
  comment: z.unknown().optional(),
});

export const estimateAccept = defineOp({
  access: "public",
  input: EstimateAcceptInput,
  run: (ctx, input) => {
    publicRateLimit(ctx, "accept", 10);
    const est = findEstimateByToken(ctx, input.token);
    if (!est) throw new OpError(404, "Estimate not found");
    if (!isEstimateAcceptable(est))
      throw new OpError(409, "This estimate can no longer be accepted.");
    const signerName = String(input.signerName ?? input.signatureName ?? "")
      .replaceAll(/[\u0000-\u001f]/g, " ")
      .trim()
      .slice(0, 120);
    if (!signerName) throw new OpError(400, "Type your full name to accept");
    const comment = typeof input.comment === "string" ? input.comment.slice(0, 2000) : null;

    const acceptedAt = new Date().toISOString();
    const ip = ctx.request.clientIp;
    const userAgent = (ctx.request.userAgent ?? "").slice(0, 300);
    const existingLogs = Array.isArray(est.auditLogsJson) ? est.auditLogsJson : [];
    const rawObj = isRecord(est.rawJson) ? est.rawJson : {};
    ctx.db
      .update(estimates)
      .set({
        accepted: true,
        status: "accepted",
        uiStatus: "accepted",
        displayStatus: "accepted",
        v3Status: "accepted",
        auditLogsJson: [
          ...existingLogs,
          {
            action: "accepted",
            signatureName: signerName,
            comment,
            timestamp: acceptedAt,
            via: "client-portal",
          },
        ],
        updatedAt: acceptedAt.replace("T", " ").slice(0, 19),
        rawJson: {
          ...rawObj,
          accepted: true,
          status: "accepted",
          ui_status: "accepted",
          display_status: "accepted",
          v3_status: "accepted",
          signature: { name: signerName, comment, acceptedAt, ip, userAgent },
        },
      })
      .where(eq(estimates.sourceId, est.sourceId))
      .run();

    ctx.services.recordEvent("estimate.accepted", "public-portal", {
      estimateSourceId: est.sourceId,
      estimateNumber: est.estimateNumber,
      organization: est.organization,
      signatureName: signerName,
    });
    return {
      ok: true as const,
      data: { accepted: true, signature: { name: signerName, acceptedAt } },
    };
  },
});

// ---------------------------------------------------------------------------
// Public checkout links
// ---------------------------------------------------------------------------

export const getCheckoutLink = defineOp({
  access: "public",
  input: SlugInput,
  run: (ctx, { slug }) => {
    publicRateLimit(ctx, "doc");
    const link = findPublicCheckoutLink(ctx, slug);
    if (!link) throw new OpError(404, "Checkout link not found");
    const taxRow = link.taxSourceId
      ? ctx.db.select().from(taxes).where(eq(taxes.sourceId, link.taxSourceId)).get()
      : undefined;
    const stripe = getStripeCheckoutConfig(ctx);
    return {
      ok: true as const,
      data: {
        urlSlug: slug,
        name: link.name ?? "",
        description: link.description ?? "",
        amount: link.amount ?? "",
        currencyCode: (link.currencyCode || getBusinessProfile(ctx.db).currency).toUpperCase(),
        tax: taxRow ? { name: taxRow.name ?? "", rate: taxRow.amount ?? "0" } : null,
        allowTips: Boolean(settingsOf(ctx)["payment-options"]?.allowTips),
        onlinePayment: {
          available: Boolean(stripe),
          provider: stripe ? ("stripe" as const) : null,
        },
        paymentInstructions: paymentInstructions(ctx),
        business: publicBusiness(ctx),
      },
    };
  },
});

export const CheckoutLinkCheckoutInput = SlugInput.extend({
  amount: z.union([z.number(), z.string().max(40)]).optional(),
  tipAmount: z
    .union([z.number(), z.string().max(40)])
    .nullable()
    .optional(),
  email: z.unknown().optional(),
});

export const checkoutLinkCheckout = defineOp({
  access: "public",
  input: CheckoutLinkCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const link = findPublicCheckoutLink(ctx, input.slug);
    if (!link) throw new OpError(404, "Checkout link not found");
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", {
        paymentInstructions: paymentInstructions(ctx),
      });
    const pricing = checkoutLinkPricing(ctx, link, input);
    const base = publicBase(ctx);
    const encoded = encodeURIComponent(input.slug);
    try {
      const session = await createStripeCheckoutSession(stripe, {
        amount: pricing.total,
        currency: pricing.currency,
        productName: link.name || "Payment",
        successUrl: `${base}/checkout/${encoded}?checkout=success`,
        cancelUrl: `${base}/checkout/${encoded}?checkout=cancelled`,
        customerEmail: prefillEmail(input.email),
        metadata: {
          freshbos_kind: "checkout_link",
          checkout_link_source_id: link.sourceId,
          base_amount: money2(pricing.base),
          tip_amount: money2(pricing.tip),
        },
      });
      return { ok: true as const, url: session.url, checkoutUrl: session.url };
    } catch (err) {
      throw checkoutFailure(ctx, err, { checkoutLinkSourceId: link.sourceId });
    }
  },
});
