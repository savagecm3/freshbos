/**
 * Shared helpers for the public portal, checkout link and Stripe ops (src/server/ops/public.ts,
 * src/server/ops/stripe.ts).
 *
 * - Public documents are only reachable through an unguessable share token, never by id or number.
 * - Responses are minimal DTOs: no raw rows, no client records, no internal ids.
 * - Online payment only exists when Stripe is configured, and only goes through Stripe Checkout.
 */
import { eq } from "drizzle-orm";
import {
  checkoutLinks,
  estimateLines,
  estimates,
  invoiceLines,
  invoices,
  taxes,
} from "../../db/schema";
import { formatMinor, parseMinor, percentOfMinor } from "../../shared/money";
import type { AppServices } from "../app-context";
import { stringOrNull } from "../app-helpers";
import { isAutoBillPending } from "../payments/saved-cards";
import { rateLimit, resolvePublicToken } from "../services/auth-store";
import { getBusinessProfile, readSettings } from "../settings-store";
import { documentBrandFrom, taxRegistrationNumbers } from "../../shared/document-style";
import type { PayPalConfig } from "../paypal";
import type { StripeConfig } from "../stripe";
import { OpError } from "./types";
import type { OpContext } from "./types";

export type InvoiceRow = typeof invoices.$inferSelect;
export type EstimateRow = typeof estimates.$inferSelect;
export type CheckoutLinkRow = typeof checkoutLinks.$inferSelect;
type LineRow = typeof invoiceLines.$inferSelect | typeof estimateLines.$inferSelect;

export const MAX_AMOUNT = 1_000_000;

/** Minor units back to a number (only for values handed to Stripe or the resource layer). */
export function toNumber(minor: number): number {
  return Number(formatMinor(minor));
}

export function sumMinor(values: Array<string | number | null | undefined>): number {
  return values.reduce<number>((sum, v) => sum + parseMinor(v), 0);
}

/** A money amount as a 2-decimal string, computed in integer minor units. */
export function money2(value: number | string | null | undefined): string {
  return formatMinor(parseMinor(value));
}

function lc(v: unknown): string {
  return String(v ?? "").toLowerCase();
}

export function settingsOf(services: Pick<AppServices, "db">): Record<string, any> {
  return readSettings(services.db) as Record<string, any>;
}

/** Stripe is configured through Worker secrets, or the Payments section in Settings. */
export function getStripeConfig(services: Pick<AppServices, "db" | "env">): StripeConfig | null {
  const settings = settingsOf(services);
  const secretKey =
    services.env.stripeSecretKey ?? stringOrNull(settings.payments?.stripeSecretKey);
  if (!secretKey) return null;
  const webhookSecret =
    services.env.stripeWebhookSecret ?? stringOrNull(settings.payments?.stripeWebhookSecret);
  return { secretKey, webhookSecret };
}

export interface StripeStatus {
  /** A secret key is set (Worker secret or Settings). */
  secretKeySet: boolean;
  /** A webhook signing secret is set (Worker secret or Settings). Without it payments are never recorded. */
  webhookSecretSet: boolean;
  /** The Stripe toggle in Settings → Payments. */
  enabled: boolean;
  /** Clients may be offered "Pay now": enabled, with both secrets. */
  ready: boolean;
}

export function getStripeStatus(services: Pick<AppServices, "db" | "env">): StripeStatus {
  const settings = settingsOf(services);
  const config = getStripeConfig(services);
  const secretKeySet = Boolean(config);
  const webhookSecretSet = Boolean(config?.webhookSecret);
  const enabled = settings.payments?.stripe === true;
  return {
    secretKeySet,
    webhookSecretSet,
    enabled,
    ready: enabled && secretKeySet && webhookSecretSet,
  };
}

/**
 * PayPal (Settings → Payments): the app's client ID and secret (the secret encrypted at rest, like
 * the Stripe key), the webhook ID used to verify PayPal's webhooks, and sandbox or live.
 */
export function getPayPalConfig(services: Pick<AppServices, "db">): PayPalConfig | null {
  const payments = settingsOf(services).payments ?? {};
  const clientId = stringOrNull(payments.paypalClientId);
  const clientSecret = stringOrNull(payments.paypalClientSecret);
  if (!clientId || !clientSecret) return null;
  return {
    clientId,
    clientSecret,
    webhookId: stringOrNull(payments.paypalWebhookId),
    sandbox: payments.paypalSandbox === true,
  };
}

export interface PayPalStatus {
  credentialsSet: boolean;
  webhookIdSet: boolean;
  enabled: boolean;
  sandbox: boolean;
  /** Clients may be offered PayPal: switched on, with credentials and the webhook ID. */
  ready: boolean;
}

export function getPayPalStatus(services: Pick<AppServices, "db">): PayPalStatus {
  const payments = settingsOf(services).payments ?? {};
  const config = getPayPalConfig(services);
  const enabled = payments.paypal === true;
  return {
    credentialsSet: Boolean(config),
    webhookIdSet: Boolean(config?.webhookId),
    enabled,
    sandbox: payments.paypalSandbox === true,
    ready: enabled && Boolean(config?.webhookId),
  };
}

/** PayPal config for taking a payment: switched on, with credentials and the webhook ID. */
export function getPayPalCheckoutConfig(services: Pick<AppServices, "db">): PayPalConfig | null {
  return getPayPalStatus(services).ready ? getPayPalConfig(services) : null;
}

/**
 * Stripe config for starting a Checkout session. Only when Stripe is switched on and BOTH secrets are
 * set: without the webhook secret a client could pay and the payment would never be recorded.
 */
export function getStripeCheckoutConfig(
  services: Pick<AppServices, "db" | "env">,
): StripeConfig | null {
  return getStripeStatus(services).ready ? getStripeConfig(services) : null;
}

/**
 * Base URL for links people open in a browser (share links, Stripe redirects): APP_URL when it is
 * configured, otherwise the origin the request came in on (the Worker serves the app and the API
 * from the same origin).
 */
export function appBaseUrl(appUrl: string | null | undefined, requestUrl: string): string {
  const configured = appUrl?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(requestUrl).origin;
}

export function publicBase(ctx: Pick<OpContext, "env" | "request">): string {
  return appBaseUrl(ctx.env.appUrl, ctx.request.url);
}

/** Per-IP rate limit for public endpoints. Throws 429. */
export function publicRateLimit(
  ctx: Pick<OpContext, "request">,
  bucket: string,
  limit = 120,
): void {
  if (!rateLimit(`public:${bucket}:${ctx.request.clientIp}`, limit, 60 * 1000))
    throw new OpError(429, "Too many requests");
}

export function publicBusiness(services: Pick<AppServices, "db">) {
  const p = getBusinessProfile(services.db);
  const settings = settingsOf(services);
  // Settings → Brand → Show Logo and Settings → Tax → Show Tax Number decide what clients see.
  const brand = documentBrandFrom(settings);
  return {
    name: p.name,
    email: p.email,
    phone: p.phone,
    address1: p.address1,
    address2: p.address2,
    city: p.city,
    province: p.province,
    postalCode: p.postalCode,
    country: p.country,
    taxNumber: brand.showTaxNumber ? p.taxNumber : "",
    // Each tax's registration number, printed beside the tax (FreshBooks); empty when hidden.
    taxNumbers: taxRegistrationNumbers(
      services.db.select({ name: taxes.name, number: taxes.number }).from(taxes).all(),
      brand.showTaxNumber,
    ),
    logoUrl: brand.showLogo ? p.logoUrl : "",
    currency: p.currency,
    locale: p.locale,
    accentColor: brand.accentColor,
  };
}

export function paymentInstructions(
  services: Pick<AppServices, "db">,
  terms?: string | null,
): string {
  const settings = settingsOf(services);
  return stringOrNull(settings.payments?.instructions) ?? stringOrNull(terms) ?? "";
}

export function lineDto(l: LineRow) {
  return {
    name: l.name ?? "",
    description: l.description ?? "",
    lineType: l.lineType ?? null,
    quantity: l.quantity ?? "0",
    unitCostAmount: l.unitCostAmount ?? "0",
    amount: l.amount ?? "0",
    taxName1: l.taxName1 ?? null,
    taxRate1: l.taxRate1 ?? null,
    taxAmount1: l.taxAmount1 ?? null,
    taxName2: l.taxName2 ?? null,
    taxRate2: l.taxRate2 ?? null,
    taxAmount2: l.taxAmount2 ?? null,
  };
}

export function totalsFor(lines: LineRow[], discountTotal: string | null, total: string | null) {
  const subtotalMinor = sumMinor(lines.map((l) => l.amount));
  const taxMinor = sumMinor(lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
  const discountMinor = parseMinor(discountTotal);
  const totalMinor = Number(total) ? parseMinor(total) : subtotalMinor + taxMinor - discountMinor;
  return {
    subtotal: formatMinor(subtotalMinor),
    taxTotal: formatMinor(taxMinor),
    discountTotal: formatMinor(discountMinor),
    total: formatMinor(totalMinor),
  };
}

export function billTo(doc: InvoiceRow | EstimateRow) {
  return {
    organization: doc.organization ?? "",
    firstName: doc.firstName ?? "",
    lastName: doc.lastName ?? "",
    street: doc.street ?? "",
    street2: doc.street2 ?? "",
    city: doc.city ?? "",
    province: doc.province ?? "",
    postalCode: doc.code ?? "",
    country: doc.country ?? "",
    vatName: doc.vatName ?? "",
    vatNumber: doc.vatNumber ?? "",
  };
}

export function isInvoiceDraft(inv: InvoiceRow): boolean {
  return [inv.status, inv.v3Status, inv.displayStatus].some((s) => lc(s) === "draft");
}

export function isInvoiceSent(inv: InvoiceRow): boolean {
  return [inv.status, inv.displayStatus, inv.v3Status].some((s) => lc(s) === "sent");
}

/** Outstanding balance in minor units. */
export function invoiceOutstandingMinor(inv: InvoiceRow): number {
  if (
    inv.outstanding !== null &&
    inv.outstanding !== "" &&
    Number.isFinite(Number(inv.outstanding))
  )
    return parseMinor(inv.outstanding);
  return parseMinor(inv.amount) - parseMinor(inv.paidAmount ?? 0);
}

export function isInvoicePayable(inv: InvoiceRow): boolean {
  if ((inv.visibilityState ?? 0) !== 0) return false;
  if (isInvoiceDraft(inv)) return false;
  if ([inv.v3Status, inv.paymentStatus, inv.displayStatus].some((s) => lc(s) === "paid"))
    return false;
  // The saved card is being charged (auto-bill); Stripe's webhook will record the payment.
  if (isAutoBillPending(inv)) return false;
  // Online payments turned off for this invoice (its settings panel): the client pays another way.
  if (!invoiceOnlinePaymentsEnabled(inv)) return false;
  return invoiceOutstandingMinor(inv) > 0;
}

/** Whether this invoice accepts online payments (on unless turned off in its settings, as in FreshBooks). */
export function invoiceOnlinePaymentsEnabled(inv: Pick<InvoiceRow, "rawJson">): boolean {
  const raw = inv.rawJson;
  return !(
    typeof raw === "object" &&
    raw !== null &&
    (raw as Record<string, unknown>).onlinePaymentsEnabled === false
  );
}

export function isEstimateAcceptable(est: EstimateRow): boolean {
  if (est.accepted || est.invoiced) return false;
  if ((est.visibilityState ?? 0) !== 0) return false;
  const statuses = [est.status, est.uiStatus, est.displayStatus, est.v3Status].map(lc);
  if (statuses.some((s) => ["accepted", "declined", "invoiced", "draft"].includes(s))) return false;
  return statuses.some((s) => ["sent", "viewed", "replied", "changes_requested"].includes(s));
}

export function isEstimateSent(est: EstimateRow): boolean {
  return [est.status, est.uiStatus, est.displayStatus].some((s) => lc(s) === "sent");
}

export function findInvoiceByToken(
  services: Pick<AppServices, "db" | "sqlite">,
  token: string,
): InvoiceRow | null {
  const sourceId = resolvePublicToken(services.sqlite, "invoice", token);
  if (!sourceId) return null;
  const inv = services.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  if (!inv || inv.visibilityState === 1) return null; // 1 = deleted; archived documents stay viewable
  return inv;
}

export function findEstimateByToken(
  services: Pick<AppServices, "db" | "sqlite">,
  token: string,
): EstimateRow | null {
  const sourceId = resolvePublicToken(services.sqlite, "estimate", token);
  if (!sourceId) return null;
  const est = services.db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
  if (!est || est.visibilityState === 1) return null; // 1 = deleted; archived documents stay viewable
  return est;
}

/** Checkout links are found by share token, or by a custom URL slug long enough not to be guessed. */
export function findPublicCheckoutLink(
  services: Pick<AppServices, "db" | "sqlite">,
  slug: string,
): CheckoutLinkRow | null {
  const bySourceId = resolvePublicToken(services.sqlite, "checkout_link", slug);
  let link = bySourceId
    ? services.db.select().from(checkoutLinks).where(eq(checkoutLinks.sourceId, bySourceId)).get()
    : undefined;
  if (!link && slug.length >= 16) {
    link = services.db.select().from(checkoutLinks).where(eq(checkoutLinks.urlSlug, slug)).get();
  }
  if (!link || link.visibilityState === 1 || link.active === false) return null;
  return link;
}

export function taxFor(
  services: Pick<AppServices, "db">,
  taxSourceId: string | null | undefined,
): { rate: number; name: string | null } {
  if (!taxSourceId) return { rate: 0, name: null };
  const row = services.db.select().from(taxes).where(eq(taxes.sourceId, taxSourceId)).get();
  if (!row) return { rate: 0, name: null };
  return { rate: Number(row.amount ?? 0) || 0, name: row.name || null };
}

/** Server-side pricing for a checkout link payment. Throws OpError(400) for invalid amounts. */
export function checkoutLinkPricing(
  services: Pick<AppServices, "db">,
  link: CheckoutLinkRow,
  body: { amount?: unknown; tipAmount?: unknown },
) {
  const settings = settingsOf(services);
  const fixed = Number(link.amount);
  const requested = Number.isFinite(fixed) && fixed > 0 ? fixed : Number(body.amount);
  if (!Number.isFinite(requested) || requested <= 0 || requested > MAX_AMOUNT)
    throw new OpError(400, "Enter an amount greater than 0");
  const baseMinor = parseMinor(requested);
  let tipMinor = 0;
  if (
    settings["payment-options"]?.allowTips &&
    body.tipAmount !== undefined &&
    body.tipAmount !== null &&
    body.tipAmount !== ""
  ) {
    const tip = Number(body.tipAmount);
    if (!Number.isFinite(tip) || tip < 0 || tip > MAX_AMOUNT)
      throw new OpError(400, "Invalid tip amount");
    tipMinor = parseMinor(tip);
  }
  const tax = taxFor(services, link.taxSourceId);
  const taxMinor = percentOfMinor(baseMinor, tax.rate);
  const currency = (link.currencyCode || getBusinessProfile(services.db).currency).toUpperCase();
  return {
    base: toNumber(baseMinor),
    tip: toNumber(tipMinor),
    taxRate: tax.rate,
    taxName: tax.name,
    taxAmount: toNumber(taxMinor),
    total: toNumber(baseMinor + taxMinor + tipMinor),
    currency,
  };
}

/** A plausible email address for Stripe's prefill, or null. */
export function prefillEmail(value: unknown): string | null {
  return typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value)
    ? value
    : null;
}

/**
 * A Stripe failure while starting a Checkout. The client gets a plain, translatable answer
 * (`code: "payment_unavailable"`); Stripe's own message goes to the event log for the owner.
 */
export function checkoutFailure(
  ctx: Pick<OpContext, "services">,
  err: unknown,
  where: Record<string, unknown> = {},
): OpError {
  ctx.services.recordEvent("stripe.checkout_failed", "public-portal", {
    ...where,
    message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
  });
  return new OpError(502, "Online payment couldn't be started. Please try again later.", {
    code: "payment_unavailable",
  });
}
