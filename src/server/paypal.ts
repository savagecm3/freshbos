/**
 * PayPal over its REST API (Orders v2, no SDK), the second payment gateway next to Stripe:
 * - an OAuth access token from the app's client ID and secret (cached until it expires),
 * - create an order for a server-computed amount and send the client to PayPal to approve it,
 * - capture the approved order, read an order (its captures and refunds), refund a capture,
 * - verify a webhook with PayPal's verify-webhook-signature API.
 * Every POST carries a PayPal-Request-Id, PayPal's idempotency key, so a retried request never
 * creates, captures or refunds twice. Payments are recorded from PayPal's own answers (the capture
 * Freshbos made) or verified webhooks, never from what the browser says.
 */
import { formatMinor, parseMinor } from "../shared/money";

export type PayPalConfig = {
  clientId: string;
  clientSecret: string;
  /** The ID PayPal gives the webhook (Developer Dashboard → your app → Webhooks). */
  webhookId: string | null;
  sandbox: boolean;
};

/** Currencies PayPal takes without decimals. */
const ZERO_DECIMAL = new Set(["HUF", "JPY", "TWD"]);

/** An amount as PayPal wants it: a string with the currency's decimals ("12.50", "1250" for JPY). */
export function toPayPalValue(minor: number, currency: string): string {
  if (ZERO_DECIMAL.has(currency.toUpperCase())) return String(Math.round(minor / 100));
  return formatMinor(minor);
}

export function paypalApiBase(config: Pick<PayPalConfig, "sandbox">): string {
  return config.sandbox ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com";
}

const tokens = new Map<string, { token: string; expiresAt: number }>();

function basicAuth(config: PayPalConfig): string {
  return `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`;
}

export class PayPalError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** PayPal's first issue code, e.g. ORDER_ALREADY_CAPTURED. */
    readonly issue: string | null = null,
  ) {
    super(message);
  }
}

async function accessToken(config: PayPalConfig): Promise<string> {
  const key = `${config.sandbox ? "sandbox" : "live"}:${config.clientId}`;
  const cached = tokens.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const resp = await fetch(`${paypalApiBase(config)}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: basicAuth(config),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: "grant_type=client_credentials",
  });
  const json = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error_description?: string;
  };
  if (!resp.ok || !json.access_token) {
    throw new PayPalError(
      `PayPal: ${json.error_description ?? `couldn't sign in (HTTP ${resp.status})`}`,
      resp.status,
    );
  }
  tokens.set(key, {
    token: json.access_token,
    expiresAt: Date.now() + Math.max(60, Number(json.expires_in) || 300) * 1000,
  });
  return json.access_token;
}

/** Forgets cached access tokens (tests, or new credentials saved). */
export function clearPayPalTokens(): void {
  tokens.clear();
}

async function paypalCall(
  config: PayPalConfig,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  requestId?: string,
): Promise<{ ok: boolean; status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await accessToken(config)}`,
    Accept: "application/json",
  };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    // Ask for the whole resource back (captures with their fee breakdown).
    headers.Prefer = "return=representation";
  }
  if (requestId) headers["PayPal-Request-Id"] = requestId.slice(0, 108);
  const resp = await fetch(`${paypalApiBase(config)}${path}`, {
    method,
    headers,
    body:
      method === "POST"
        ? typeof body === "string"
          ? body
          : JSON.stringify(body ?? {})
        : undefined,
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, any>;
  return { ok: resp.ok, status: resp.status, json };
}

function paypalError(status: number, json: Record<string, any>): PayPalError {
  const issue = Array.isArray(json.details) ? (json.details[0]?.issue ?? null) : null;
  const detail = Array.isArray(json.details) ? json.details[0]?.description : null;
  const message = detail || json.message || json.error_description || `HTTP ${status}`;
  return new PayPalError(`PayPal: ${message}`, status, issue);
}

export type PayPalCapture = {
  id: string;
  /** COMPLETED, PENDING, DECLINED, REFUNDED, PARTIALLY_REFUNDED, FAILED. */
  status: string;
  amountMinor: number;
  currency: string;
  feeMinor: number | null;
  netMinor: number | null;
  /** What the order was created with: the invoice's source id. */
  customId: string | null;
  orderId: string | null;
};

export type PayPalRefund = {
  id: string;
  captureId: string | null;
  amountMinor: number;
  currency: string;
  /** COMPLETED, PENDING, FAILED, CANCELLED. */
  status: string;
  created: number | null;
};

export type PayPalOrder = {
  id: string;
  /** CREATED, PAYER_ACTION_REQUIRED, APPROVED, COMPLETED, VOIDED. */
  status: string;
  customId: string | null;
  amountMinor: number;
  currency: string;
  captures: PayPalCapture[];
  refunds: PayPalRefund[];
  /** Where to send the client to approve it. */
  approveUrl: string | null;
};

function minorOf(amount: { value?: unknown; currency_code?: unknown } | undefined): number {
  return parseMinor(String(amount?.value ?? "0"));
}

function linkTo(links: unknown, rel: string): string | null {
  if (!Array.isArray(links)) return null;
  const link = links.find((l) => l && typeof l === "object" && l.rel === rel);
  return typeof link?.href === "string" ? link.href : null;
}

/** A capture object (from an order, a capture call or a webhook). */
export function parsePayPalCapture(
  obj: unknown,
  orderId: string | null = null,
): PayPalCapture | null {
  if (!obj || typeof obj !== "object") return null;
  const c = obj as Record<string, any>;
  if (typeof c.id !== "string" || !c.id) return null;
  const breakdown = c.seller_receivable_breakdown ?? {};
  const related = c.supplementary_data?.related_ids?.order_id;
  return {
    id: c.id,
    status: String(c.status ?? ""),
    amountMinor: minorOf(c.amount),
    currency: String(c.amount?.currency_code ?? "").toUpperCase(),
    feeMinor: breakdown.paypal_fee ? minorOf(breakdown.paypal_fee) : null,
    netMinor: breakdown.net_amount ? minorOf(breakdown.net_amount) : null,
    customId: typeof c.custom_id === "string" ? c.custom_id : null,
    orderId: typeof related === "string" ? related : orderId,
  };
}

/** A refund object (from an order, a refund call or a webhook). */
export function parsePayPalRefund(obj: unknown): PayPalRefund | null {
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, any>;
  if (typeof r.id !== "string" || !r.id) return null;
  const up = linkTo(r.links, "up");
  const captureId = up ? (/\/captures\/([^/?#]+)/.exec(up)?.[1] ?? null) : null;
  const created = Date.parse(String(r.create_time ?? ""));
  return {
    id: r.id,
    captureId,
    amountMinor: minorOf(r.amount),
    currency: String(r.amount?.currency_code ?? "").toUpperCase(),
    status: String(r.status ?? "PENDING"),
    created: Number.isFinite(created) ? Math.floor(created / 1000) : null,
  };
}

export function parsePayPalOrder(json: Record<string, any>): PayPalOrder {
  const units: any[] = Array.isArray(json.purchase_units) ? json.purchase_units : [];
  const id = String(json.id ?? "");
  const captures: PayPalCapture[] = [];
  const refunds: PayPalRefund[] = [];
  for (const unit of units) {
    for (const c of unit?.payments?.captures ?? []) {
      const parsed = parsePayPalCapture(c, id);
      if (parsed) captures.push(parsed);
    }
    for (const r of unit?.payments?.refunds ?? []) {
      const parsed = parsePayPalRefund(r);
      if (parsed) refunds.push(parsed);
    }
  }
  return {
    id,
    status: String(json.status ?? ""),
    customId: typeof units[0]?.custom_id === "string" ? units[0].custom_id : null,
    amountMinor: minorOf(units[0]?.amount),
    currency: String(units[0]?.amount?.currency_code ?? "").toUpperCase(),
    captures,
    refunds,
    approveUrl: linkTo(json.links, "payer-action") ?? linkTo(json.links, "approve"),
  };
}

/** Creates an order the client approves at PayPal. `requestId` makes a retried call return the same order. */
export async function createPayPalOrder(
  config: PayPalConfig,
  input: {
    amountMinor: number;
    currency: string;
    description: string;
    /** The invoice's source id: comes back on the capture. */
    customId: string;
    returnUrl: string;
    cancelUrl: string;
    brandName?: string | null;
    requestId: string;
  },
): Promise<PayPalOrder> {
  const currency = input.currency.toUpperCase();
  const { ok, status, json } = await paypalCall(
    config,
    "POST",
    "/v2/checkout/orders",
    {
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: "default",
          custom_id: input.customId.slice(0, 127),
          description: input.description.slice(0, 127),
          amount: { currency_code: currency, value: toPayPalValue(input.amountMinor, currency) },
        },
      ],
      payment_source: {
        paypal: {
          experience_context: {
            return_url: input.returnUrl,
            cancel_url: input.cancelUrl,
            user_action: "PAY_NOW",
            shipping_preference: "NO_SHIPPING",
            ...(input.brandName ? { brand_name: input.brandName.slice(0, 127) } : {}),
          },
        },
      },
    },
    input.requestId,
  );
  if (!ok) throw paypalError(status, json);
  const order = parsePayPalOrder(json);
  if (!order.id || !order.approveUrl)
    throw new PayPalError("PayPal didn't return a page to approve the payment", status);
  return order;
}

/** Captures an approved order. An order captured before is read back instead of failing. */
export async function capturePayPalOrder(
  config: PayPalConfig,
  orderId: string,
): Promise<PayPalOrder> {
  const { ok, status, json } = await paypalCall(
    config,
    "POST",
    `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    {},
    `freshbos-capture-${orderId}`,
  );
  if (ok) return parsePayPalOrder(json);
  const err = paypalError(status, json);
  if (err.issue === "ORDER_ALREADY_CAPTURED") return getPayPalOrder(config, orderId);
  throw err;
}

export async function getPayPalOrder(config: PayPalConfig, orderId: string): Promise<PayPalOrder> {
  const { ok, status, json } = await paypalCall(
    config,
    "GET",
    `/v2/checkout/orders/${encodeURIComponent(orderId)}`,
  );
  if (!ok) throw paypalError(status, json);
  return parsePayPalOrder(json);
}

/** Refunds (part of) a capture. `requestId` makes a retried call return the first refund. */
export async function refundPayPalCapture(
  config: PayPalConfig,
  input: {
    captureId: string;
    amountMinor: number;
    currency: string;
    requestId: string;
    note?: string;
  },
): Promise<PayPalRefund> {
  const currency = input.currency.toUpperCase();
  const { ok, status, json } = await paypalCall(
    config,
    "POST",
    `/v2/payments/captures/${encodeURIComponent(input.captureId)}/refund`,
    {
      amount: { currency_code: currency, value: toPayPalValue(input.amountMinor, currency) },
      ...(input.note ? { note_to_payer: input.note.slice(0, 255) } : {}),
    },
    input.requestId,
  );
  const refund = ok ? parsePayPalRefund(json) : null;
  if (!refund) throw paypalError(status, json);
  return { ...refund, captureId: refund.captureId ?? input.captureId };
}

/** PayPal's refund statuses in the words the refunds module uses (Stripe's). */
export function refundStatusOf(status: string): string {
  switch (status.toUpperCase()) {
    case "COMPLETED":
      return "succeeded";
    case "FAILED":
      return "failed";
    case "CANCELLED":
      return "canceled";
    default:
      return "pending";
  }
}

/**
 * Verifies a webhook with PayPal (POST /v1/notifications/verify-webhook-signature). The raw body is
 * passed through as it arrived, not parsed and re-serialized, so PayPal checks the bytes it signed.
 */
export async function verifyPayPalWebhook(
  config: PayPalConfig,
  rawBody: string,
  headers: {
    transmissionId: string | null;
    transmissionTime: string | null;
    transmissionSig: string | null;
    certUrl: string | null;
    authAlgo: string | null;
  },
): Promise<boolean> {
  if (!config.webhookId) return false;
  const { transmissionId, transmissionTime, transmissionSig, certUrl, authAlgo } = headers;
  if (!transmissionId || !transmissionTime || !transmissionSig || !certUrl || !authAlgo)
    return false;
  // Only PayPal's own certificates.
  let host = "";
  try {
    const u = new URL(certUrl);
    host = u.protocol === "https:" ? u.hostname : "";
  } catch {
    return false;
  }
  if (!/(^|\.)paypal\.com$/i.test(host)) return false;
  const body = `{"auth_algo":${JSON.stringify(authAlgo)},"cert_url":${JSON.stringify(certUrl)},"transmission_id":${JSON.stringify(transmissionId)},"transmission_sig":${JSON.stringify(transmissionSig)},"transmission_time":${JSON.stringify(transmissionTime)},"webhook_id":${JSON.stringify(config.webhookId)},"webhook_event":${rawBody}}`;
  const { ok, json } = await paypalCall(
    config,
    "POST",
    "/v1/notifications/verify-webhook-signature",
    body,
  );
  return ok && json.verification_status === "SUCCESS";
}
