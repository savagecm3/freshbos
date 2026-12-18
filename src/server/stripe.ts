/**
 * Minimal Stripe integration over the REST API (no SDK dependency):
 * - create a Checkout Session for a server-computed amount (optionally saving the card),
 * - charge a saved card off-session (auto-bill), read a PaymentIntent's card, detach a card,
 * - refund a PaymentIntent and list its refunds,
 * - verify webhook signatures (`Stripe-Signature`, HMAC-SHA256, 5 minute tolerance).
 * Payments are only recorded from verified webhooks; nothing here pretends a charge happened.
 */
import { parseMinor } from "../shared/money";

export type StripeConfig = { secretKey: string; webhookSecret: string | null };

/** Currencies Stripe treats as zero-decimal (amounts are not multiplied by 100). */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

/** Amount in Stripe's smallest currency unit, computed exactly (no float multiplication). */
export function toStripeAmount(amount: number | string, currency: string): number {
  return parseMinor(amount, ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2);
}

export function fromStripeAmount(amount: number, currency: string): number {
  const cur = currency.toUpperCase();
  return ZERO_DECIMAL.has(cur) ? amount : amount / 100;
}

/**
 * The Checkout page language for a client's document locale (shared/document-i18n.ts): Stripe's
 * `locale` (https://docs.stripe.com/api/checkout/sessions/create#create_checkout_session-locale), with
 * the regional variants Stripe has (en-GB, es-419, fr-CA, pt-BR). Every Freshbos document language is
 * a Stripe Checkout language; anything else is left to Stripe ("auto", the browser's language).
 */
export function stripeCheckoutLocale(
  doc: { language: string; locale?: string | null } | null | undefined,
): string | null {
  if (!doc?.language) return null;
  const language = doc.language.toLowerCase();
  const region = (String(doc.locale ?? "").split(/[-_]/)[1] ?? "").toUpperCase();
  if (language === "en") return region === "GB" ? "en-GB" : "en";
  if (language === "fr") return region === "CA" ? "fr-CA" : "fr";
  if (language === "pt") return region === "BR" ? "pt-BR" : "pt";
  if (language === "es") return region && region !== "ES" ? "es-419" : "es";
  return STRIPE_CHECKOUT_LANGUAGES.has(language) ? language : null;
}

const STRIPE_CHECKOUT_LANGUAGES = new Set([
  "bg",
  "cs",
  "da",
  "de",
  "el",
  "et",
  "fi",
  "hr",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "ms",
  "mt",
  "nb",
  "nl",
  "pl",
  "ro",
  "ru",
  "sk",
  "sl",
  "sv",
  "th",
  "tr",
  "vi",
  "zh",
]);

export async function createStripeCheckoutSession(
  config: StripeConfig,
  input: {
    amount: number;
    currency: string;
    productName: string;
    successUrl: string;
    cancelUrl: string;
    customerEmail?: string | null;
    /** Checkout's language (stripeCheckoutLocale); Stripe picks the browser's when it's left out. */
    locale?: string | null;
    metadata: Record<string, string>;
    /**
     * One line per item instead of a single `productName` line (a portal payment of several
     * invoices). `amount` must equal their sum.
     */
    lineItems?: Array<{ name: string; amount: number | string }>;
    /** Save the card on a Stripe customer for later off-session charges (the client's existing customer, if known). */
    saveCard?: {
      customerId: string | null;
      /** Who a Canadian PAD mandate is with: an individual ("personal") or a business. */
      payerType?: "personal" | "business";
    };
  },
): Promise<{ id: string; url: string }> {
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", input.successUrl);
  params.set("cancel_url", input.cancelUrl);
  if (input.saveCard) {
    params.set("payment_intent_data[setup_future_usage]", "off_session");
    if (input.saveCard.customerId) params.set("customer", input.saveCard.customerId);
    else params.set("customer_creation", "always");
    // Canadian pre-authorized debit (PAD) can only be saved under a mandate that says how it's used:
    // sporadic debits, one per invoice, with an individual ("personal") or a business. Without this
    // Checkout doesn't offer PAD at all.
    const cur = input.currency.toUpperCase();
    if (cur === "CAD" || cur === "USD") {
      params.set(
        "payment_method_options[acss_debit][mandate_options][payment_schedule]",
        "sporadic",
      );
      params.set(
        "payment_method_options[acss_debit][mandate_options][transaction_type]",
        input.saveCard.payerType ?? "business",
      );
    }
  }
  if (input.customerEmail && !input.saveCard?.customerId)
    params.set("customer_email", input.customerEmail);
  if (input.locale) params.set("locale", input.locale);
  const items = input.lineItems?.length
    ? input.lineItems
    : [{ name: input.productName, amount: input.amount }];
  items.forEach((item, i) => {
    params.set(`line_items[${i}][price_data][currency]`, input.currency.toLowerCase());
    params.set(
      `line_items[${i}][price_data][product_data][name]`,
      item.name.slice(0, 250) || "Payment",
    );
    params.set(
      `line_items[${i}][price_data][unit_amount]`,
      String(toStripeAmount(item.amount, input.currency)),
    );
    params.set(`line_items[${i}][quantity]`, "1");
  });
  for (const [k, v] of Object.entries(input.metadata)) {
    params.set(`metadata[${k}]`, v);
    params.set(`payment_intent_data[metadata][${k}]`, v);
  }

  const resp = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const json = (await resp.json().catch(() => ({}))) as {
    id?: string;
    url?: string;
    error?: { message?: string };
  };
  if (!resp.ok || !json.url || !json.id) {
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  }
  return { id: json.id, url: json.url };
}

/**
 * Accounts default to the API version they were created on. Before 2022-11-15 a PaymentIntent embeds its
 * charges, which a restricted key can only read with Charges and Disputes access, so pin a newer version.
 */
export const STRIPE_API_VERSION = "2024-06-20";

type StripeErrorBody = {
  error?: {
    message?: string;
    code?: string;
    decline_code?: string;
    type?: string;
    payment_intent?: { id?: string; status?: string };
  };
};

async function stripeCall(
  config: StripeConfig,
  method: "GET" | "POST",
  path: string,
  params?: URLSearchParams,
  idempotencyKey?: string,
): Promise<{ ok: boolean; status: number; json: Record<string, any> & StripeErrorBody }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.secretKey}`,
    "Stripe-Version": STRIPE_API_VERSION,
  };
  if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const resp = await fetch(`https://api.stripe.com${path}`, {
    method,
    headers,
    body: method === "POST" ? (params?.toString() ?? "") : undefined,
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, any> & StripeErrorBody;
  return { ok: resp.ok, status: resp.status, json };
}

function stripeError(status: number, json: StripeErrorBody): Error {
  return new Error(
    json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${status}`,
  );
}

/**
 * Payment methods AutoPay can charge again without the client: cards, and bank accounts debited under
 * a mandate (ACH in the US, pre-authorized debit in Canada, SEPA Direct Debit in Europe).
 */
export const SAVABLE_METHOD_TYPES = [
  "card",
  "us_bank_account",
  "acss_debit",
  "sepa_debit",
] as const;
export type SavedMethodType = (typeof SAVABLE_METHOD_TYPES)[number];

export function isBankMethodType(type: string | null | undefined): boolean {
  return type === "us_bank_account" || type === "acss_debit" || type === "sepa_debit";
}

export type SavedCardDetails = {
  customerId: string;
  paymentMethodId: string;
  /** "card" when omitted (cards saved before bank accounts could be). */
  methodType?: SavedMethodType;
  /** Card brand ("visa"); null for a bank account. */
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  bankName?: string | null;
  /** The mandate a bank account is debited under (from the payment's charge). */
  mandateId?: string | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * The card or bank account a payment used, when Stripe saved it on a customer (setup_future_usage).
 * Null when the payment method can't be saved for AutoPay or the payment has no customer.
 */
export async function getSavedCardFromPaymentIntent(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<SavedCardDetails | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=payment_method&expand[]=latest_charge`,
  );
  if (!ok) throw stripeError(status, json);
  return savedMethodFromPaymentIntent(json);
}

/** The savable payment method of a PaymentIntent with `payment_method` (and `latest_charge`) expanded. */
export function savedMethodFromPaymentIntent(json: Record<string, any>): SavedCardDetails | null {
  const pm = json.payment_method;
  const customerId = typeof json.customer === "string" ? json.customer : json.customer?.id;
  if (!customerId || !pm || typeof pm !== "object" || !pm.id) return null;
  const type = String(pm.type ?? "");
  if (!(SAVABLE_METHOD_TYPES as readonly string[]).includes(type)) return null;
  const details = (pm[type] ?? {}) as Record<string, any>;
  const charge = json.latest_charge;
  const chargeDetails =
    charge && typeof charge === "object" ? (charge.payment_method_details?.[type] ?? {}) : {};
  if (type === "card") {
    return {
      customerId,
      paymentMethodId: String(pm.id),
      methodType: "card",
      brand: str(details.brand),
      last4: str(details.last4),
      expMonth: Number.isFinite(Number(details.exp_month)) ? Number(details.exp_month) : null,
      expYear: Number.isFinite(Number(details.exp_year)) ? Number(details.exp_year) : null,
    };
  }
  return {
    customerId,
    paymentMethodId: String(pm.id),
    methodType: type as SavedMethodType,
    brand: null,
    last4: str(details.last4),
    expMonth: null,
    expYear: null,
    bankName: str(details.bank_name) ?? str(chargeDetails.bank_name),
    mandateId: str(chargeDetails.mandate) ?? str(json.mandate),
  };
}

export type OffSessionChargeResult =
  /** Stripe accepted the charge; the webhook records the payment. */
  | { outcome: "started"; paymentIntentId: string; status: string }
  /** Declined, or the bank wants the client to confirm (SCA): nothing was charged. */
  | { outcome: "failed"; paymentIntentId: string | null; code: string | null; message: string };

/**
 * Charges a saved card without the client present (auto-bill). The idempotency key makes a repeated
 * call for the same invoice return the first charge instead of charging again.
 */
export async function chargeSavedCard(
  config: StripeConfig,
  input: {
    amount: number | string;
    currency: string;
    customerId: string;
    paymentMethodId: string;
    /** "card" when omitted. A saved bank account is debited under its mandate. */
    methodType?: string | null;
    mandateId?: string | null;
    description: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<OffSessionChargeResult> {
  const params = new URLSearchParams();
  params.set("amount", String(toStripeAmount(input.amount, input.currency)));
  params.set("currency", input.currency.toLowerCase());
  params.set("customer", input.customerId);
  params.set("payment_method", input.paymentMethodId);
  // Without the type, a PaymentIntent only allows the account's default methods, which leave out bank
  // debits, so a saved bank account would be refused.
  params.set("payment_method_types[]", input.methodType || "card");
  if (input.mandateId && isBankMethodType(input.methodType)) params.set("mandate", input.mandateId);
  params.set("off_session", "true");
  params.set("confirm", "true");
  params.set("description", input.description.slice(0, 1000));
  for (const [k, v] of Object.entries(input.metadata)) params.set(`metadata[${k}]`, v);
  let res: Awaited<ReturnType<typeof stripeCall>>;
  try {
    res = await stripeCall(config, "POST", "/v1/payment_intents", params, input.idempotencyKey);
  } catch (err) {
    return {
      outcome: "failed",
      paymentIntentId: null,
      code: "network_error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const { ok, status, json } = res;
  if (ok && json.id && (json.status === "succeeded" || json.status === "processing")) {
    return { outcome: "started", paymentIntentId: String(json.id), status: String(json.status) };
  }
  if (ok && json.id) {
    return {
      outcome: "failed",
      paymentIntentId: String(json.id),
      code: String(json.status ?? "") || null,
      message: `Payment ${json.status}`,
    };
  }
  return {
    outcome: "failed",
    paymentIntentId: json.error?.payment_intent?.id ?? null,
    code: json.error?.decline_code ?? json.error?.code ?? null,
    message: stripeError(status, json).message,
  };
}

/** Removes a saved card from its Stripe customer. A card that's already gone counts as removed. */
export async function detachStripePaymentMethod(
  config: StripeConfig,
  paymentMethodId: string,
): Promise<void> {
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    `/v1/payment_methods/${encodeURIComponent(paymentMethodId)}/detach`,
  );
  if (ok || status === 404) return;
  if (json.error?.code === "resource_missing" || /not attached/i.test(json.error?.message ?? ""))
    return;
  throw stripeError(status, json);
}

/** Makes a Stripe customer for a client (to save a card on). The key makes a retry return the same one. */
export async function createStripeCustomer(
  config: StripeConfig,
  input: {
    name: string | null;
    email: string | null;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<string> {
  const params = new URLSearchParams();
  if (input.name) params.set("name", input.name.slice(0, 250));
  if (input.email) params.set("email", input.email.slice(0, 250));
  for (const [k, v] of Object.entries(input.metadata)) params.set(`metadata[${k}]`, v);
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/customers",
    params,
    input.idempotencyKey,
  );
  if (!ok || typeof json.id !== "string") throw stripeError(status, json);
  return json.id;
}

/**
 * A card PaymentIntent that staff confirm in the browser with Stripe Elements (the virtual terminal):
 * the card goes from Stripe's field to Stripe, never through Freshbos. Returns its client secret.
 */
export async function createCardPaymentIntent(
  config: StripeConfig,
  input: {
    amount: number | string;
    currency: string;
    customerId: string | null;
    saveCard: boolean;
    description: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<{ id: string; clientSecret: string; status: string }> {
  const params = new URLSearchParams();
  params.set("amount", String(toStripeAmount(input.amount, input.currency)));
  params.set("currency", input.currency.toLowerCase());
  params.set("payment_method_types[]", "card");
  if (input.customerId) params.set("customer", input.customerId);
  if (input.saveCard) params.set("setup_future_usage", "off_session");
  params.set("description", input.description.slice(0, 1000));
  for (const [k, v] of Object.entries(input.metadata)) params.set(`metadata[${k}]`, v);
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/payment_intents",
    params,
    input.idempotencyKey,
  );
  if (!ok || typeof json.id !== "string" || typeof json.client_secret !== "string")
    throw stripeError(status, json);
  return { id: json.id, clientSecret: json.client_secret, status: String(json.status ?? "") };
}

/** A PaymentIntent with its payment method and charge, or null when Stripe has no such one. */
export async function getStripePaymentIntentFull(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<Record<string, any> | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=payment_method&expand[]=latest_charge`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return json;
}

export type StripePaymentIntentState = {
  id: string;
  /** `requires_payment_method`, `processing`, `succeeded`, `canceled`, ... */
  status: string;
};

/** A PaymentIntent's status, or null when Stripe has no such PaymentIntent. */
export async function getStripePaymentIntent(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<StripePaymentIntentState | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return { id: String(json.id ?? paymentIntentId), status: String(json.status ?? "") };
}

/**
 * Cancels a PaymentIntent that hasn't been paid, so it can never be paid later. Returns its status
 * afterwards: `canceled`, or (when it had already gone through) `processing` or `succeeded`.
 */
export async function cancelStripePaymentIntent(
  config: StripeConfig,
  paymentIntentId: string,
  idempotencyKey: string,
): Promise<string> {
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`,
    new URLSearchParams(),
    idempotencyKey,
  );
  if (ok) return String(json.status ?? "canceled");
  // Already canceled, or past the point where it can be: report what it is now.
  const current = await getStripePaymentIntent(config, paymentIntentId);
  if (current) return current.status;
  throw stripeError(status, json);
}

export type StripeRefund = {
  id: string;
  paymentIntentId: string | null;
  /** In the currency's major unit (12.5 = $12.50). */
  amount: number;
  /** Uppercase ISO code. */
  currency: string;
  /** `pending`, `requires_action`, `succeeded`, `failed` or `canceled`. */
  status: string;
  reason: string | null;
  /** Unix seconds. */
  created: number | null;
};

/** A Stripe Refund object (from the API or a webhook) in Freshbos' terms; null when it isn't one. */
export function parseStripeRefund(obj: unknown): StripeRefund | null {
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, any>;
  if (typeof r.id !== "string" || !r.id.startsWith("re_")) return null;
  const currency = String(r.currency ?? "").toUpperCase();
  const pi = typeof r.payment_intent === "string" ? r.payment_intent : r.payment_intent?.id;
  return {
    id: r.id,
    paymentIntentId: typeof pi === "string" ? pi : null,
    amount: fromStripeAmount(Number(r.amount ?? 0), currency),
    currency,
    status: String(r.status ?? "pending"),
    reason: typeof r.reason === "string" ? r.reason : null,
    created: Number.isFinite(Number(r.created)) ? Number(r.created) : null,
  };
}

export const STRIPE_REFUND_REASONS = ["duplicate", "fraudulent", "requested_by_customer"] as const;
export type StripeRefundReason = (typeof STRIPE_REFUND_REASONS)[number];

/**
 * Refunds (part of) a PaymentIntent. The idempotency key makes a retried request return the first
 * refund instead of refunding twice.
 */
export async function createStripeRefund(
  config: StripeConfig,
  input: {
    paymentIntentId: string;
    amount: number | string;
    currency: string;
    reason: StripeRefundReason | null;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<StripeRefund> {
  const params = new URLSearchParams();
  params.set("payment_intent", input.paymentIntentId);
  params.set("amount", String(toStripeAmount(input.amount, input.currency)));
  if (input.reason) params.set("reason", input.reason);
  for (const [k, v] of Object.entries(input.metadata)) params.set(`metadata[${k}]`, v);
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/refunds",
    params,
    input.idempotencyKey,
  );
  const refund = ok ? parseStripeRefund(json) : null;
  if (!refund) throw stripeError(status, json);
  return refund;
}

/** Every refund of a PaymentIntent, as Stripe has them now. */
export async function listStripeRefunds(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<StripeRefund[]> {
  const out: StripeRefund[] = [];
  let startingAfter: string | null = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ payment_intent: paymentIntentId, limit: "100" });
    if (startingAfter) q.set("starting_after", startingAfter);
    const { ok, status, json } = await stripeCall(config, "GET", `/v1/refunds?${q.toString()}`);
    if (!ok) throw stripeError(status, json);
    const data: unknown[] = Array.isArray(json.data) ? json.data : [];
    for (const item of data) {
      const r = parseStripeRefund(item);
      if (r) out.push(r);
    }
    if (!json.has_more || data.length === 0) break;
    startingAfter = out[out.length - 1]?.id ?? null;
    if (!startingAfter) break;
  }
  return out;
}

export type StripeCheckoutSessionState = {
  /** `open`, `complete` or `expired`. */
  status: string | null;
  url: string | null;
  amountTotal: number | null;
  /** Lowercase ISO code. */
  currency: string | null;
  /** `paid`, `unpaid` or `no_payment_required`. */
  paymentStatus: string | null;
  /** The PaymentIntent's status: `processing` while a bank debit clears, `requires_payment_method` after it failed. */
  paymentIntentStatus: string | null;
};

/** A Checkout Session's state, or null when Stripe has no such session. */
export async function getStripeCheckoutSession(
  config: StripeConfig,
  id: string,
): Promise<StripeCheckoutSessionState | null> {
  const resp = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent`,
    {
      headers: { Authorization: `Bearer ${config.secretKey}` },
    },
  );
  if (resp.status === 404) return null;
  const json = (await resp.json().catch(() => ({}))) as {
    status?: string;
    url?: string;
    amount_total?: number;
    currency?: string;
    payment_status?: string;
    payment_intent?: { status?: string } | string | null;
    error?: { message?: string };
  };
  if (!resp.ok)
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  return {
    status: json.status ?? null,
    url: json.url ?? null,
    amountTotal: typeof json.amount_total === "number" ? json.amount_total : null,
    currency: json.currency?.toLowerCase() ?? null,
    paymentStatus: json.payment_status ?? null,
    paymentIntentStatus:
      typeof json.payment_intent === "object" && json.payment_intent
        ? (json.payment_intent.status ?? null)
        : null,
  };
}

/** Expires an open Checkout Session, so the customer can no longer pay it. */
export async function expireStripeCheckoutSession(config: StripeConfig, id: string): Promise<void> {
  const resp = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}/expire`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.secretKey}` },
    },
  );
  if (!resp.ok) {
    const json = (await resp.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  }
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Verifies a `Stripe-Signature` header against the raw request body (WebCrypto HMAC-SHA256, so it
 * runs the same in Workers and in tests).
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim());
  const timestamp = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`)),
  );
  return signatures.some((sig) => {
    const given = hexToBytes(sig);
    return given !== null && constantTimeEqual(given, expected);
  });
}
