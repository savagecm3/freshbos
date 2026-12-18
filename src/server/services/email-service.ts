import { desc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients, estimates, invoices, sentEmails } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import {
  defaultDocumentEmail,
  documentTranslator,
  resolveDocumentLocale,
} from "../../shared/document-i18n";
import { resolveEmailTemplate } from "../../shared/email-templates";
import type { EmailTemplateId } from "../../shared/email-templates";
import { formatMoney, getBusinessProfile, readSettings } from "../settings-store";
import {
  clientAccountUrl,
  documentStorage,
  loadDocumentLogo,
  onlinePaymentReady,
  portalUrlFor,
} from "./document-assets";
import { loadProposalImages } from "./proposal-images";
import {
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
} from "./pdf-service";

export type SendEmailInput = {
  clientSourceId?: string | null;
  entityType?: string | null;
  entitySourceId?: string | null;
  toEmail?: string | string[] | null;
  to?: string | string[] | null;
  email?: string | string[] | null;
  ccEmail?: string | string[] | null;
  cc?: string | string[] | null;
  subject?: string | null;
  body?: string | null;
  bodyHtml?: string | null;
  bodyText?: string | null;
  message?: string | null;
  attachPdf?: boolean;
  /** What the email is, when it isn't the document itself (e.g. "reminder"); stored as `type`. */
  kind?: string | null;
  /** Files attached to the invoice or estimate, sent along with the email (FreshBooks parity). */
  fileAttachments?: FileAttachment[];
  /** Client statements: the period to cover (YYYY-MM-DD). */
  periodStart?: string | null;
  periodEnd?: string | null;
  /**
   * Reply-To for this email. Without it: the email type's template (Settings → Email → Email
   * templates), else the Reply-To in Settings → Email.
   */
  replyTo?: string | null;
  /**
   * The copy kept in Sent Emails when it must differ from what was sent: a link that lets anyone
   * open the client's documents (a share or sign-in link) is left out of the stored copy.
   */
  storedBody?: string | null;
};

export type ListSentEmailsFilter = {
  clientSourceId?: string | null;
  entityType?: string | null;
  entitySourceId?: string | null;
  q?: string | null;
};

export type EmailProvider = "smtp" | "cloudflare" | "resend" | "postmark";

export type SmtpConfig = {
  host: string | null;
  port: number;
  /** Implicit TLS (usually port 465). Otherwise STARTTLS is required. */
  secure: boolean;
  user: string | null;
  pass: string | null;
  /** Bare sender address, e.g. billing@example.com. */
  from: string | null;
  /** Display name for the From header (the business name). */
  fromName: string;
  /** Settings → Email "Reply-To", when set to a valid address. */
  replyTo?: string | null;
  /** Allow plaintext SMTP (no TLS). Only for local test servers. */
  allowInsecure: boolean;
};

/** Which transport delivers mail, and its settings. */
export type EmailTransportConfig = SmtpConfig & {
  provider: EmailProvider;
  /** API key / server token for HTTP providers (Resend, Postmark). */
  apiKey: string | null;
};

export type OutgoingEmail = {
  from: string;
  fromName: string;
  replyTo?: string | null;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  pdfAttachment?: PdfAttachment | null;
  /** Further files (the document's attachments), after the PDF. */
  fileAttachments?: FileAttachment[];
};

/**
 * Delivers one message. SMTP works on Node; the HTTP providers (Resend, Postmark) work on both Node
 * and Cloudflare Workers, where raw TCP sockets may be unavailable.
 */
export interface EmailTransport {
  readonly provider: EmailProvider;
  /** Short description for the sent-email log, never containing secrets. */
  readonly label: string;
  send(message: OutgoingEmail): Promise<{ response: string }>;
}

type PdfAttachment = {
  filename: string;
  buffer: Buffer;
};

/** A stored file sent with an email (an invoice or estimate attachment). */
export type FileAttachment = {
  filename: string;
  mediaType: string;
  buffer: Buffer;
};

/** Every attachment of a message, the document PDF first. */
function attachmentsOf(m: {
  pdfAttachment?: PdfAttachment | null;
  fileAttachments?: FileAttachment[];
}): FileAttachment[] {
  return [
    ...(m.pdfAttachment
      ? [{ ...m.pdfAttachment, mediaType: "application/pdf" } satisfies FileAttachment]
      : []),
    ...(m.fileAttachments ?? []),
  ];
}

export const EMAIL_NOT_CONFIGURED_MESSAGE =
  "Email is not configured. Set up SMTP in Settings → Email.";

/** Thrown when SMTP is not configured. Routes map it to HTTP 503. */
export class EmailNotConfiguredError extends Error {
  readonly status = 503;
  constructor() {
    super(EMAIL_NOT_CONFIGURED_MESSAGE);
    this.name = "EmailNotConfiguredError";
  }
}

/** Thrown for invalid input (no or bad recipient). Routes map it to HTTP 400. */
export class EmailValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "EmailValidationError";
  }
}

/** Thrown when the SMTP server rejected or could not take the message. Routes map it to HTTP 502. */
export class EmailDeliveryError extends Error {
  readonly status = 502;
  constructor(message: string) {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

function str(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const joined = value
      .map((v) => String(v ?? "").trim())
      .filter(Boolean)
      .join(", ");
    return joined.length > 0 ? joined : null;
  }
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ADDRESS_RE = /^[^\s@<>"',;\\()\[\]:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** Extracts the bare address from `Name <a@b.c>` or `a@b.c`. Returns null when invalid. */
export function parseAddress(input: string): string | null {
  const trimmed = input.replaceAll(/[\r\n]/g, "").trim();
  const angle = trimmed.match(/<([^<>]+)>\s*$/);
  const addr = (angle ? angle[1] : trimmed).trim();
  return ADDRESS_RE.test(addr) && addr.length <= 254 ? addr : null;
}

/** Splits a comma/semicolon separated list into validated bare addresses. Throws on any invalid entry. */
export function parseAddressList(input: string | null): string[] {
  if (!input) return [];
  const parts = input
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const addr = parseAddress(part);
    if (!addr)
      throw new EmailValidationError(
        `Invalid email address: ${part.replaceAll(/[\r\n]/g, "").slice(0, 100)}`,
      );
    if (!out.includes(addr)) out.push(addr);
  }
  if (out.length > 50) throw new EmailValidationError("Too many recipients");
  return out;
}

function envFlag(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

let envOverrides: Record<string, string | undefined> | null = null;
let runtimeName: "node" | "worker" = "worker";

/**
 * A TCP socket in the shape of Cloudflare's `connect()` from `cloudflare:sockets`. The Worker passes
 * the real one through `configureSmtpConnector()`; tests can pass a fake.
 */
export type SmtpSocket = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<unknown>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
  startTls(options?: { expectedServerHostname?: string }): SmtpSocket;
};
export type SmtpConnector = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on" | "off" | "starttls"; allowHalfOpen: boolean },
) => SmtpSocket;

let smtpConnector: SmtpConnector | null = null;

/**
 * The Worker's `send_email` binding (Cloudflare Email Service), in the shape this module uses. The
 * Durable Object passes `env.EMAIL` through `configureEmailBinding()`; tests can pass a fake.
 */
export type EmailBinding = {
  send(message: {
    from: { email: string; name: string };
    to: string[];
    cc?: string[];
    replyTo?: string;
    subject: string;
    text: string;
    attachments?: {
      disposition: "attachment";
      filename: string;
      type: string;
      content: ArrayBufferView;
    }[];
  }): Promise<{ messageId: string }>;
};

let emailBinding: EmailBinding | null = null;

/** Sets the Cloudflare Email Service binding (`env.EMAIL`), or null when the Worker has none. */
export function configureEmailBinding(binding: EmailBinding | null | undefined): void {
  emailBinding = binding ?? null;
}

/** Sets how SMTP opens TCP connections (the Worker passes `connect` from `cloudflare:sockets`). */
export function configureSmtpConnector(connector: SmtpConnector | null): void {
  smtpConnector = connector;
}

/**
 * Passes the runtime's env vars/secrets (SMTP_*, EMAIL_PROVIDER, EMAIL_API_KEY, ...). The Worker has
 * no process environment: all configuration comes from its bindings.
 */
export function configureEmailRuntime(opts: {
  runtime: "node" | "worker";
  env?: Record<string, unknown>;
}) {
  runtimeName = opts.runtime;
  if (!opts.env) {
    envOverrides = null;
    return;
  }
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(opts.env)) if (typeof v === "string") out[k] = v;
  envOverrides = out;
}

function readEnv(name: string): string | undefined {
  const value = envOverrides?.[name];
  return value !== undefined && value !== "" ? value : undefined;
}

function normalizeProvider(value: string | null): EmailProvider | null {
  const v = (value ?? "").trim().toLowerCase();
  return v === "smtp" || v === "cloudflare" || v === "resend" || v === "postmark" ? v : null;
}

/** SMTP config from env (SMTP_*) first, then Settings → Email. Sender defaults to the business email. */
export function resolveSmtpConfig(db: DatabaseClient): SmtpConfig {
  const settings = readSettings(db) as Record<string, any>;
  const emails = isRecord(settings.emails) ? settings.emails : {};
  const business = isRecord(settings.business) ? settings.business : {};

  const host = str(readEnv("SMTP_HOST")) ?? str(emails.smtpHost);
  const port = Number(readEnv("SMTP_PORT") ?? emails.smtpPort ?? 587) || 587;
  const secureEnv = readEnv("SMTP_SECURE");
  const secure =
    secureEnv !== undefined ? envFlag(secureEnv) : Boolean(emails.smtpSecure) || port === 465;
  const user = str(readEnv("SMTP_USER")) ?? str(emails.smtpUser);
  const pass = str(readEnv("SMTP_PASS")) ?? str(emails.smtpPass);
  const fromRaw =
    str(readEnv("EMAIL_FROM")) ??
    str(readEnv("SMTP_FROM")) ??
    str(emails.smtpFrom) ??
    str(business.email);
  const from = fromRaw ? parseAddress(fromRaw) : null;
  const fromName = str(business.name) ?? APP_NAME;
  const replyToRaw = str(emails.replyToEmail);
  const replyTo = replyToRaw ? parseAddress(replyToRaw) : null;
  const allowInsecure =
    envFlag(readEnv("SMTP_ALLOW_INSECURE")) ||
    (host !== null && /^(localhost|127\.0\.0\.1|::1)$/i.test(host));

  return { host, port, secure, user, pass, from, fromName, replyTo, allowInsecure };
}

/**
 * Full transport config. The provider comes from EMAIL_PROVIDER (env) or Settings → Email
 * (`provider`); it defaults to SMTP. HTTP providers take their key from EMAIL_API_KEY (or
 * RESEND_API_KEY / POSTMARK_SERVER_TOKEN) or the write-only `apiKey` setting.
 */
export function resolveEmailTransportConfig(db: DatabaseClient): EmailTransportConfig {
  const smtp = resolveSmtpConfig(db);
  const settings = readSettings(db) as Record<string, any>;
  const emails = isRecord(settings.emails) ? settings.emails : {};
  const provider =
    normalizeProvider(str(readEnv("EMAIL_PROVIDER"))) ??
    normalizeProvider(str(emails.provider)) ??
    "smtp";
  let apiKey = str(readEnv("EMAIL_API_KEY"));
  if (!apiKey && provider === "resend") apiKey = str(readEnv("RESEND_API_KEY"));
  if (!apiKey && provider === "postmark") apiKey = str(readEnv("POSTMARK_SERVER_TOKEN"));
  if (!apiKey) apiKey = str(emails.apiKey);
  return { ...smtp, provider, apiKey };
}

export function isEmailConfigured(db: DatabaseClient): boolean {
  const cfg = resolveEmailTransportConfig(db);
  if (!cfg.from) return false;
  if (cfg.provider === "smtp") return Boolean(cfg.host);
  if (cfg.provider === "cloudflare") return emailBinding !== null;
  return Boolean(cfg.apiKey);
}

/** Builds the transport for a config. Returns null when the config is incomplete. */
export function createEmailTransport(cfg: EmailTransportConfig): EmailTransport | null {
  if (!cfg.from) return null;
  if (cfg.provider === "cloudflare")
    return emailBinding ? createCloudflareTransport(emailBinding) : null;
  if (cfg.provider === "resend") return cfg.apiKey ? createResendTransport(cfg.apiKey) : null;
  if (cfg.provider === "postmark") return cfg.apiKey ? createPostmarkTransport(cfg.apiKey) : null;
  if (!cfg.host) return null;
  return {
    provider: "smtp",
    label: `SMTP (${cfg.host}:${cfg.port})`,
    async send(message) {
      try {
        const result = await deliverViaSmtp({ config: cfg, ...message });
        return { response: result.smtpResponse };
      } catch (err) {
        if (runtimeName === "worker") {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `${msg} (if your SMTP server can't be reached from Cloudflare, choose Cloudflare Email Service, Resend or Postmark in Settings → Email)`,
          );
        }
        throw err;
      }
    },
  };
}

function formatFromHeader(name: string, address: string): string {
  return `${formatDisplayName(name)} <${address}>`;
}

async function readProviderError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const msg = json.message ?? json.Message ?? json.error ?? json.name;
    if (typeof msg === "string" && msg) return msg.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300) || res.statusText;
}

/** What to do about each Email Service error code (developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes). */
const CLOUDFLARE_EMAIL_ERRORS: Record<string, string> = {
  E_SENDER_DOMAIN_NOT_AVAILABLE:
    "the From address's domain is not onboarded for sending. Onboard it in the Cloudflare dashboard under Email Service → Email Sending, or change the From address in Settings → Email",
  E_SENDER_DOMAIN_NOT_CONFIGURED:
    "the From address's domain has no Email Sending configuration. Onboard it in the Cloudflare dashboard under Email Service → Email Sending",
  E_EMAIL_SENDING_NOT_READY:
    "Email Sending setup for this domain is still in progress. Try again in a few minutes",
  E_RECIPIENT_PLAN_RESTRICTED:
    "sending to customers needs the Workers Paid plan (the free plan only sends to verified addresses in your Cloudflare account). Upgrade, or use SMTP",
  E_RECIPIENT_NOT_ALLOWED:
    "the recipient is not allowed. Onboard the From address's domain under Email Service → Email Sending",
  E_SENDER_NOT_VERIFIED: "the From address is not allowed by the EMAIL binding",
  E_RATE_LIMIT_EXCEEDED: "the sending limit was reached. Try again later",
  E_DAILY_LIMIT_EXCEEDED: "today's sending limit was reached. Try again tomorrow",
};

function createCloudflareTransport(binding: EmailBinding): EmailTransport {
  return {
    provider: "cloudflare",
    label: "Cloudflare Email Service",
    async send(m) {
      const subject = sanitizeHeaderValue(m.subject);
      try {
        const result = await binding.send({
          from: { email: m.from, name: m.fromName },
          to: m.to,
          ...(m.cc.length ? { cc: m.cc } : {}),
          ...(m.replyTo ? { replyTo: m.replyTo } : {}),
          subject,
          text: m.body || subject,
          ...(attachmentsOf(m).length
            ? {
                attachments: attachmentsOf(m).map((a) => ({
                  disposition: "attachment" as const,
                  filename: safeAttachmentName(a.filename),
                  type: a.mediaType,
                  content: new Uint8Array(a.buffer),
                })),
              }
            : {}),
        });
        return { response: `Cloudflare Email Service id ${result.messageId}` };
      } catch (err) {
        const code = isRecord(err) && typeof err.code === "string" ? err.code : null;
        const message = err instanceof Error ? err.message : String(err);
        const hint = code ? CLOUDFLARE_EMAIL_ERRORS[code] : undefined;
        throw new Error(
          `Cloudflare Email Service rejected the message${code ? ` (${code})` : ""}: ${hint ?? message}`,
        );
      }
    },
  };
}

function createResendTransport(apiKey: string): EmailTransport {
  return {
    provider: "resend",
    label: "Resend API",
    async send(m) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: formatFromHeader(m.fromName, m.from),
          to: m.to,
          ...(m.cc.length ? { cc: m.cc } : {}),
          ...(m.replyTo ? { reply_to: m.replyTo } : {}),
          subject: sanitizeHeaderValue(m.subject),
          text: m.body,
          ...(attachmentsOf(m).length
            ? {
                attachments: attachmentsOf(m).map((a) => ({
                  filename: safeAttachmentName(a.filename),
                  content: a.buffer.toString("base64"),
                })),
              }
            : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok)
        throw new Error(
          `Resend rejected the message (${res.status}): ${await readProviderError(res)}`,
        );
      const json = (await res.json().catch(() => ({}))) as { id?: string };
      return { response: `Resend id ${json.id ?? "unknown"}` };
    },
  };
}

function createPostmarkTransport(serverToken: string): EmailTransport {
  return {
    provider: "postmark",
    label: "Postmark API",
    async send(m) {
      const res = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: {
          "X-Postmark-Server-Token": serverToken,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          From: formatFromHeader(m.fromName, m.from),
          To: m.to.join(", "),
          ...(m.cc.length ? { Cc: m.cc.join(", ") } : {}),
          ...(m.replyTo ? { ReplyTo: m.replyTo } : {}),
          Subject: sanitizeHeaderValue(m.subject),
          TextBody: m.body,
          MessageStream: "outbound",
          ...(attachmentsOf(m).length
            ? {
                Attachments: attachmentsOf(m).map((a) => ({
                  Name: safeAttachmentName(a.filename),
                  Content: a.buffer.toString("base64"),
                  ContentType: a.mediaType,
                })),
              }
            : {}),
        }),
        signal: AbortSignal.timeout(20000),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ErrorCode?: number;
        Message?: string;
        MessageID?: string;
      };
      if (!res.ok || (json.ErrorCode && json.ErrorCode !== 0)) {
        throw new Error(
          `Postmark rejected the message (${res.status}): ${String(json.Message ?? res.statusText).slice(0, 300)}`,
        );
      }
      return { response: `Postmark id ${json.MessageID ?? "unknown"}` };
    },
  };
}

export function listSentEmails(db: DatabaseClient, filters?: ListSentEmailsFilter) {
  const rows = db
    .select()
    .from(sentEmails)
    .orderBy(desc(sentEmails.sentAt), desc(sentEmails.id))
    .all();

  return rows.filter((row) => {
    if (filters?.clientSourceId && row.clientSourceId !== filters.clientSourceId) return false;
    if (filters?.entityType && row.entityType !== filters.entityType) return false;
    if (filters?.entitySourceId && row.entitySourceId !== filters.entitySourceId) return false;
    if (filters?.q) {
      const needle = filters.q.toLowerCase();
      const hay = [
        row.toEmail,
        row.ccEmail,
        row.subject,
        row.body,
        row.entityType,
        row.entitySourceId,
        row.clientSourceId,
        row.status,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

async function generatePdfAttachment(
  db: DatabaseClient,
  entityType: string,
  entitySourceId: string | null,
  clientSourceId: string | null,
  period: { start?: string; end?: string } = {},
): Promise<PdfAttachment | null> {
  const options = { logo: await loadDocumentLogo(db) };
  if (entityType === "invoice" && entitySourceId) {
    const buffer = generateInvoicePdfBuffer(db, entitySourceId, options);
    const inv = db.select().from(invoices).where(eq(invoices.sourceId, entitySourceId)).get();
    return buffer
      ? { buffer, filename: `Invoice-${inv?.invoiceNumber || entitySourceId}.pdf` }
      : null;
  }
  if (entityType === "estimate" && entitySourceId) {
    const buffer = generateEstimatePdfBuffer(db, entitySourceId, {
      ...options,
      proposalImages: await loadProposalImages(db, documentStorage(), entitySourceId),
    });
    const est = db.select().from(estimates).where(eq(estimates.sourceId, entitySourceId)).get();
    return buffer
      ? { buffer, filename: `Estimate-${est?.estimateNumber || entitySourceId}.pdf` }
      : null;
  }
  if (
    (entityType === "statement" || entityType === "client_statement") &&
    (entitySourceId || clientSourceId)
  ) {
    const targetClientId = clientSourceId || entitySourceId!;
    const buffer = generateClientStatementPdfBuffer(db, targetClientId, period, options);
    const suffix = period.end ? `-${period.end}` : "";
    return buffer ? { buffer, filename: `Statement${suffix}.pdf` } : null;
  }
  return null;
}

function attachmentUrlFor(
  entityType: string,
  entitySourceId: string | null,
  clientSourceId: string | null,
): string | null {
  if (entityType === "invoice" && entitySourceId)
    return `/api/invoices/${encodeURIComponent(entitySourceId)}/pdf?format=pdf`;
  if (entityType === "estimate" && entitySourceId)
    return `/api/estimates/${encodeURIComponent(entitySourceId)}/pdf?format=pdf`;
  const clientId = clientSourceId || entitySourceId;
  if ((entityType === "statement" || entityType === "client_statement") && clientId) {
    return `/api/clients/${encodeURIComponent(clientId)}/statement?format=pdf`;
  }
  return null;
}

/**
 * Placeholders for invoice and estimate emails (Settings → Email lists them). Anything else in
 * {{double braces}} is left out of the email, so a typo never reaches the client.
 */
export const EMAIL_TEMPLATE_VARIABLES = [
  "client_name",
  "client_first_name",
  "company_name",
  "business_name",
  "invoice_number",
  "estimate_number",
  "amount_due",
  "due_date",
  "link",
] as const;

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replaceAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const k = key.toLowerCase();
    return k in vars ? vars[k] : "";
  });
}

/** "Jan 15, 2026" in the business locale (the date is a calendar date: no timezone shift). */
export function formatEmailDate(iso: string, locale: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
  } catch {
    return iso.slice(0, 10);
  }
}

/** Removes leftover {{placeholders}} (from a custom email or an unknown name) and tidies the gaps they leave. */
function stripPlaceholders(text: string): string {
  if (!/\{\{[^{}]*\}\}/.test(text)) return text;
  return text
    .replaceAll(/\{\{[^{}]*\}\}/g, "")
    .replaceAll(/[ \t]{2,}/g, " ")
    .replaceAll(/ +([,.!?;:])/g, "$1")
    .replaceAll(/[ \t]+$/gm, "");
}

/**
 * Adds the client-portal link to an invoice or estimate email when the message doesn't already
 * have it (FreshBooks puts a "View Invoice" / "Pay Now" button in every invoice email). It goes
 * before the signature when the message ends with it.
 */
function withPortalLink(
  body: string,
  linkLine: string,
  url: string,
  signature: string | null,
): string {
  if (!url || body.includes(url)) return body;
  const block = `${linkLine}\n${url}`;
  const sig = signature?.trim();
  const trimmed = body.replace(/\s+$/, "");
  if (sig && trimmed.endsWith(sig)) {
    const before = trimmed.slice(0, trimmed.length - sig.length).replace(/\s+$/, "");
    return `${before ? `${before}\n\n` : ""}${block}\n\n${sig}`;
  }
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

/**
 * Sends an email through the configured SMTP server and records it in `sent_emails`.
 * - Not configured: throws EmailNotConfiguredError (nothing is recorded).
 * - No/invalid recipient: throws EmailValidationError.
 * - SMTP failure: records the attempt with status "failed" and throws EmailDeliveryError.
 */
export async function sendEmail(db: DatabaseClient, input: SendEmailInput) {
  const settings = readSettings(db) as Record<string, any>;
  const businessName = str(settings.business?.name) ?? "";
  const entityType = str(input.entityType) ?? "general";
  const entitySourceId = str(input.entitySourceId);
  let clientSourceId = str(input.clientSourceId);

  let resolvedTo = str(input.toEmail ?? input.to ?? input.email);
  let resolvedSubject = str(input.subject);
  let resolvedBody = str(input.body ?? input.message ?? input.bodyText ?? input.bodyHtml);

  // Notification emails (src/server/notifications) arrive finished: they're filed under the
  // invoice or estimate but get none of the invoice email's text, links or footer.
  const finished = CLIENT_NOTIFICATION_KINDS.has(str(input.kind) ?? "");
  if ((entityType === "invoice" || entityType === "estimate") && entitySourceId && !finished) {
    const doc =
      entityType === "invoice"
        ? db.select().from(invoices).where(eq(invoices.sourceId, entitySourceId)).get()
        : db.select().from(estimates).where(eq(estimates.sourceId, entitySourceId)).get();
    if (doc) {
      if (!clientSourceId) clientSourceId = doc.clientSourceId;
      const client = clientSourceId
        ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
        : undefined;
      const clientName =
        client?.organization ||
        [client?.firstName, client?.lastName].filter(Boolean).join(" ") ||
        doc.organization ||
        "";
      const number =
        entityType === "invoice"
          ? ((doc as typeof invoices.$inferSelect).invoiceNumber ?? doc.sourceId)
          : ((doc as typeof estimates.$inferSelect).estimateNumber ?? doc.sourceId);
      // The client-portal link ("View and pay online"), when the app's address is known.
      const link = portalUrlFor(entityType, doc.sourceId) ?? "";
      const profile = getBusinessProfile(db);
      const currency = doc.currencyCode || profile.currency;
      const outstanding =
        entityType === "invoice"
          ? ((doc as typeof invoices.$inferSelect).outstanding ?? doc.amount)
          : doc.amount;
      const dueIso =
        entityType === "invoice" ? ((doc as typeof invoices.$inferSelect).dueDate ?? "") : "";
      // The client's language and number format (see resolveDocumentLocale), like the built-in text.
      const docLocale = resolveDocumentLocale({
        clientLanguage: client?.language,
        clientCountry: client?.pCountry,
        businessLocale: profile.locale,
      });
      const vars: Record<string, string> = {
        invoice_number: number,
        estimate_number: number,
        client_name: clientName,
        client_first_name: client?.firstName || clientName,
        business_name: businessName,
        company_name: businessName,
        amount_due:
          outstanding != null && outstanding !== ""
            ? formatMoney(outstanding, currency, docLocale.locale || profile.locale)
            : "",
        due_date: dueIso ? formatEmailDate(dueIso, docLocale.locale || profile.locale) : "",
        link,
      };
      if (!resolvedTo) resolvedTo = str(client?.email);
      // Without a saved template, the built-in text is in the client's language (FreshBooks parity).
      const builtIn = defaultDocumentEmail({
        language: docLocale.language,
        kind:
          entityType === "invoice"
            ? "invoice"
            : (doc as typeof estimates.$inferSelect).isProposal
              ? "proposal"
              : "estimate",
        number,
        businessName,
        recipientName: client?.firstName || clientName,
      });
      // A saved template is sent as written; the English text the settings page used to save as
      // the default counts as the built-in text (see resolveEmailTemplate).
      const saved = resolveEmailTemplate(
        settings,
        entityType === "invoice" ? "invoice" : "estimate",
      );
      if (!resolvedSubject) resolvedSubject = str(saved.subject) ?? builtIn.subject;
      if (!resolvedBody) resolvedBody = str(saved.body) ?? builtIn.message;
      // Variables from Settings → Email templates are filled in whether the text is the saved default or was edited.
      resolvedSubject = fillTemplate(resolvedSubject, vars);
      resolvedBody = fillTemplate(resolvedBody, vars);
      if (link) {
        const linkLine =
          entityType === "invoice"
            ? onlinePaymentReady(db) &&
              (doc.rawJson as Record<string, unknown> | null)?.onlinePaymentsEnabled !== false
              ? `Pay now: view and pay invoice ${number} online at`
              : `View invoice ${number} online at`
            : `View and accept estimate ${number} online at`;
        resolvedBody = withPortalLink(resolvedBody, linkLine, link, str(saved.effectiveSignature));
      }
      // Footer: the client account, where the client sees all their documents (FreshBooks: "Log in
      // to view all invoices / estimates / proposals"). The sign-in page, never a sign-in link.
      const accountUrl = clientAccountUrl();
      if (accountUrl && resolvedBody !== null && !resolvedBody.includes(accountUrl)) {
        const t = documentTranslator(docLocale.language);
        const footer = `${t("portalEmailFooter", { business: businessName || APP_NAME })}\n${accountUrl}`;
        resolvedBody = `${resolvedBody.replace(/\s+$/, "")}\n\n--\n${footer}`;
      }
    }
  } else if (entityType === "client_statement" && clientSourceId) {
    // Statements: the merge fields of the statement template (Settings → Email → Email templates).
    const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
    if (!resolvedTo) resolvedTo = str(client?.email);
    const clientName =
      client?.organization || [client?.firstName, client?.lastName].filter(Boolean).join(" ") || "";
    const locale = resolveDocumentLocale({
      clientLanguage: client?.language,
      clientCountry: client?.pCountry,
      businessLocale: getBusinessProfile(db).locale,
    }).locale;
    const vars: Record<string, string> = {
      client_name: clientName,
      client_first_name: client?.firstName || clientName,
      company_name: businessName,
      business_name: businessName,
      start_date: input.periodStart ? formatEmailDate(input.periodStart, locale) : "",
      end_date: input.periodEnd ? formatEmailDate(input.periodEnd, locale) : "",
    };
    if (resolvedSubject) resolvedSubject = fillTemplate(resolvedSubject, vars);
    if (resolvedBody) resolvedBody = fillTemplate(resolvedBody, vars);
  } else if (clientSourceId && !resolvedTo) {
    const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
    if (client?.email) resolvedTo = client.email;
  }

  const toList = parseAddressList(resolvedTo);
  if (toList.length === 0)
    throw new EmailValidationError(
      "No recipient email address. Add an email to the client or enter one.",
    );
  const ccList = parseAddressList(str(input.ccEmail ?? input.cc));
  // Unknown {{placeholders}} never reach the client.
  if (resolvedSubject) resolvedSubject = stripPlaceholders(resolvedSubject);
  if (resolvedBody) resolvedBody = stripPlaceholders(resolvedBody);
  const subject = sanitizeHeaderValue(
    resolvedSubject ?? (businessName ? `Message from ${businessName}` : `Message from ${APP_NAME}`),
  ).slice(0, 300);
  const body = resolvedBody ?? "";

  const transportConfig = resolveEmailTransportConfig(db);
  const transport = createEmailTransport(transportConfig);
  if (!transport || !transportConfig.from) throw new EmailNotConfiguredError();
  const templateId = templateIdFor(entityType, str(input.kind));
  const replyTo =
    parseAddress(str(input.replyTo) ?? "") ??
    (templateId
      ? parseAddress(resolveEmailTemplate(settings, templateId).effectiveReplyTo)
      : null) ??
    transportConfig.replyTo ??
    null;

  const shouldAttachPdf =
    input.attachPdf !== undefined
      ? Boolean(input.attachPdf)
      : ["invoice", "estimate", "statement", "client_statement"].includes(entityType);
  const pdfAttachment = shouldAttachPdf
    ? await generatePdfAttachment(db, entityType, entitySourceId, clientSourceId, {
        start: str(input.periodStart) ?? undefined,
        end: str(input.periodEnd) ?? undefined,
      })
    : null;
  // An explicitly requested PDF that can't be built must not be silently dropped.
  if (input.attachPdf === true && !pdfAttachment) {
    throw new EmailValidationError(
      `Couldn't create the PDF attachment for this ${entityType.replaceAll("_", " ")}. Nothing was sent.`,
    );
  }

  const fileAttachments = input.fileAttachments ?? [];

  const sentAt = new Date().toISOString();
  const sourceId = `email-${crypto.randomUUID()}`;
  let status: "sent" | "failed" = "sent";
  let deliveryDetail = `Delivered via ${transport.label}`;
  let smtpResponse: string | null = null;
  let errorMessage: string | null = null;

  try {
    const result = await transport.send({
      from: transportConfig.from,
      fromName: transportConfig.fromName,
      replyTo,
      to: toList,
      cc: ccList,
      subject,
      body,
      pdfAttachment,
      fileAttachments,
    });
    smtpResponse = result.response.slice(0, 500);
  } catch (err) {
    status = "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
    deliveryDetail = `${transport.label} error: ${errorMessage}`;
  }

  const toEmail = toList.join(", ");
  const ccEmail = ccList.length ? ccList.join(", ") : null;
  const attachmentUrl = pdfAttachment
    ? attachmentUrlFor(entityType, entitySourceId, clientSourceId)
    : null;
  const rawJson = {
    id: sourceId,
    source_id: sourceId,
    client_source_id: clientSourceId,
    entity_type: entityType,
    entity_source_id: entitySourceId,
    ...(str(input.kind) ? { type: str(input.kind) } : {}),
    from_email: transportConfig.from,
    provider: transport.provider,
    to_email: toEmail,
    cc_email: ccEmail,
    reply_to: replyTo,
    subject,
    attach_pdf: Boolean(pdfAttachment),
    attachment_filename: pdfAttachment?.filename ?? null,
    attachment_byte_length: pdfAttachment?.buffer.byteLength ?? null,
    attachment_url: attachmentUrl,
    file_attachments: fileAttachments.map((a) => ({
      filename: a.filename,
      byte_length: a.buffer.byteLength,
    })),
    status,
    sent_at: sentAt,
    delivery_detail: deliveryDetail,
    smtp_response: smtpResponse,
  };

  db.insert(sentEmails)
    .values({
      sourceId,
      clientSourceId,
      entityType,
      entitySourceId,
      toEmail,
      ccEmail,
      subject,
      body: input.storedBody ?? body,
      status,
      sentAt,
      rawJson,
    })
    .run();

  if (status === "failed")
    throw new EmailDeliveryError(`Email could not be delivered: ${errorMessage}`);

  const savedRow = db.select().from(sentEmails).where(eq(sentEmails.sourceId, sourceId)).get()!;
  return {
    ...savedRow,
    previewUrl: null as string | null,
    deliveryDetail,
    attachmentFilename: pdfAttachment?.filename ?? null,
    attachmentUrl,
  };
}

/** Client notification emails, composed in src/server/notifications/notification-emails.ts. */
const CLIENT_NOTIFICATION_KINDS = new Set([
  "payment_receipt",
  "comment_reply",
  "credit_issued",
  "refund",
]);

/** The template an email follows, for its Reply-To (Settings → Email → Email templates). */
function templateIdFor(entityType: string, kind: string | null): EmailTemplateId | null {
  if (kind === "reminder") return "reminder";
  if (kind === "payment_receipt" || kind === "credit_issued" || kind === "refund") return kind;
  if (kind === "comment_reply") return "comment_reply";
  if (entityType === "invoice") return "invoice";
  if (entityType === "estimate") return "estimate";
  if (entityType === "client_statement" || entityType === "statement") return "statement";
  return null;
}

/** Removes CR/LF and other control characters from a header value. */
export function sanitizeHeaderValue(value: string): string {
  return value.replaceAll(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
}

/** RFC 2047 encoded-word for non-ASCII header text. */
function encodeHeaderWord(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\u0020-\u007e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf-8").toString("base64")}?=`;
}

function formatDisplayName(name: string): string {
  const clean = sanitizeHeaderValue(name).slice(0, 120);
  if (!/^[\u0020-\u007e]*$/.test(clean)) return encodeHeaderWord(clean);
  return `"${clean.replaceAll(/["\\]/g, "")}"`;
}

function safeAttachmentName(filename: string): string {
  return (
    sanitizeHeaderValue(filename)
      .replaceAll(/["\\/]/g, "_")
      .slice(0, 150) || "document.pdf"
  );
}

function wrapBase64(b64: string): string {
  return b64.replaceAll(/(.{76})/g, "$1\r\n");
}

function domainOf(address: string): string {
  return address.split("@")[1]?.toLowerCase() || "localhost";
}

export function buildMimeMessage(opts: {
  from: string;
  fromName: string;
  replyTo?: string | null;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  pdfAttachment?: PdfAttachment | null;
  fileAttachments?: FileAttachment[];
}): string {
  const domain = domainOf(opts.from);
  const msgId = `<${crypto.randomUUID()}@${domain}>`;
  const headers = [
    `From: ${formatDisplayName(opts.fromName)} <${opts.from}>`,
    ...(opts.replyTo ? [`Reply-To: ${opts.replyTo}`] : []),
    `To: ${opts.to.join(", ")}`,
    ...(opts.cc.length ? [`Cc: ${opts.cc.join(", ")}`] : []),
    `Subject: ${encodeHeaderWord(opts.subject)}`,
    `Message-ID: ${msgId}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  ];
  const textPart = wrapBase64(Buffer.from(opts.body, "utf-8").toString("base64"));
  const attachments = attachmentsOf(opts);
  if (attachments.length === 0) {
    headers.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
    return `${headers.join("\r\n")}\r\n\r\n${textPart}`;
  }
  const boundary = `----=_Part_${crypto.randomUUID().replaceAll("-", "")}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    textPart,
  ];
  for (const a of attachments) {
    const safeFilename = safeAttachmentName(a.filename);
    const mediaType = /^[a-z]+\/[a-z0-9.+-]+$/i.test(a.mediaType)
      ? a.mediaType
      : "application/octet-stream";
    parts.push(
      `--${boundary}`,
      `Content-Type: ${mediaType}; name="${safeFilename}"`,
      `Content-Disposition: attachment; filename="${safeFilename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(a.buffer.toString("base64")),
    );
  }
  parts.push(`--${boundary}--`);
  return `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}`;
}

/** Reads SMTP replies (possibly multi-line, e.g. `250-...` then `250 ...`) from a socket. */
class SmtpReader {
  private buffer = "";
  private readonly decoder = new TextDecoder();
  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async read(): Promise<{ code: number; text: string }> {
    for (;;) {
      const lines = this.buffer.split(/\r?\n/);
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const text = lines.slice(0, i + 1).join("\n");
          this.buffer = lines.slice(i + 1).join("\n");
          return { code: Number(lines[i].slice(0, 3)), text };
        }
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("SMTP server closed the connection");
      this.buffer += this.decoder.decode(value, { stream: true });
      if (this.buffer.length > 64 * 1024) throw new Error("SMTP reply too long");
    }
  }

  release(): void {
    this.buffer = "";
    try {
      this.reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Minimal SMTP client over Cloudflare TCP sockets (`cloudflare:sockets`, no extra dependency).
 * TLS certificates are always verified by the runtime. Without implicit TLS (port 465) the server
 * must offer STARTTLS before any credentials are sent, unless `allowInsecure` is set (local test
 * servers only). Supports AUTH PLAIN and AUTH LOGIN.
 */
async function deliverViaSmtp(opts: {
  config: SmtpConfig;
  replyTo?: string | null;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  pdfAttachment?: PdfAttachment | null;
  fileAttachments?: FileAttachment[];
}): Promise<{ smtpResponse: string }> {
  const { config, replyTo, to, cc, subject, body, pdfAttachment, fileAttachments } = opts;
  if (!smtpConnector) throw new Error("SMTP sockets are not available in this runtime");
  const host = config.host!;
  const port = config.port;
  const from = config.from!;
  const ehloName = domainOf(from);
  const encoder = new TextEncoder();

  let socket = smtpConnector(
    { hostname: host, port },
    { secureTransport: config.secure ? "on" : "starttls", allowHalfOpen: false },
  );
  let reader = new SmtpReader(socket.readable.getReader());
  let writer = socket.writable.getWriter();

  const send = async (cmd: string, expected = [2, 3], redact = false) => {
    await writer.write(encoder.encode(`${cmd}\r\n`));
    const resp = await reader.read();
    if (!expected.includes(Math.floor(resp.code / 100))) {
      throw new Error(
        `SMTP ${redact ? "authentication" : cmd.split(" ")[0]} failed (${resp.code}): ${resp.text.slice(0, 300)}`,
      );
    }
    return resp;
  };

  const conversation = async (): Promise<{ smtpResponse: string }> => {
    await socket.opened;
    const greeting = await reader.read();
    if (Math.floor(greeting.code / 100) !== 2)
      throw new Error(`Unexpected SMTP greeting: ${greeting.text.slice(0, 200)}`);
    let ehlo = await send(`EHLO ${ehloName}`);

    if (!config.secure) {
      if (/STARTTLS/i.test(ehlo.text)) {
        await send("STARTTLS", [2]);
        reader.release();
        writer.releaseLock();
        socket = socket.startTls({ expectedServerHostname: host });
        reader = new SmtpReader(socket.readable.getReader());
        writer = socket.writable.getWriter();
        ehlo = await send(`EHLO ${ehloName}`);
      } else if (!config.allowInsecure) {
        throw new Error(
          "SMTP server does not offer STARTTLS; refusing to send credentials or mail over plaintext. Use port 465 (TLS) or a server that supports STARTTLS.",
        );
      }
    }

    if (config.user && config.pass) {
      const authLine = ehlo.text.split("\n").find((l) => /AUTH/i.test(l)) ?? "";
      if (/\bPLAIN\b/i.test(authLine) || !/\bLOGIN\b/i.test(authLine)) {
        const token = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, "utf-8").toString(
          "base64",
        );
        await send(`AUTH PLAIN ${token}`, [2], true);
      } else {
        await send("AUTH LOGIN", [3]);
        await send(Buffer.from(config.user, "utf-8").toString("base64"), [3], true);
        await send(Buffer.from(config.pass, "utf-8").toString("base64"), [2], true);
      }
    }

    await send(`MAIL FROM:<${from}>`, [2]);
    for (const rcpt of [...to, ...cc]) await send(`RCPT TO:<${rcpt}>`, [2]);
    await send("DATA", [3]);
    const mime = buildMimeMessage({
      from,
      fromName: config.fromName,
      replyTo,
      to,
      cc,
      subject,
      body,
      pdfAttachment,
      fileAttachments,
    });
    // Dot-stuffing (base64 bodies never start with ".", but headers/boundaries are checked anyway).
    const stuffed = mime.replaceAll("\r\n.", "\r\n..");
    const dataResp = await send(`${stuffed}\r\n.`, [2]);
    try {
      await writer.write(encoder.encode("QUIT\r\n"));
    } catch {
      // ignore
    }
    return { smtpResponse: dataResp.text.slice(0, 500) };
  };

  try {
    return await withTimeout(conversation(), 30000, "SMTP connection timed out");
  } finally {
    socket.close().catch(() => undefined);
  }
}
