/**
 * Email templates for every email Freshbos sends to clients (Settings → Email → Email templates),
 * as in FreshBooks (Settings → Emails & Templates,
 * https://support.freshbooks.com/hc/en-us/articles/360044800411): each type has its own subject and
 * message with merge fields, and here also its own signature and reply-to address.
 *
 * - A part left empty uses the built-in text, translated into each client's language
 *   (src/shared/document-i18n.ts). Text the business wrote is sent as written, never translated.
 * - Signature: the template's own, else the one in Settings → Email, added at the end of the
 *   message (or where the message has {{signature}}). FreshBooks adds the signature "to the bottom
 *   of every email FreshBooks sends on your behalf".
 * - Reply-to: the template's own, else the one in Settings → Email, else the From address.
 *
 * Storage, in the `emails` settings section: invoice and estimate subjects and messages keep their
 * original keys (defaultSubject, defaultMessage, defaultEstimateSubject, defaultEstimateMessage), the
 * reminder text stays in Settings → Reminders, and everything else is in `templates[id]`.
 *
 * Shared by the server (sending) and the browser (Settings → Email, the send dialog).
 */
import { DEFAULT_REMINDER_BODY, DEFAULT_REMINDER_SUBJECT } from "./late-payments";

export const EMAIL_TEMPLATE_IDS = [
  "invoice",
  "estimate",
  "statement",
  "reminder",
  "payment_receipt",
  "payment_failed",
  "credit_issued",
  "refund",
  "comment_reply",
  "portal_invite",
] as const;
export type EmailTemplateId = (typeof EMAIL_TEMPLATE_IDS)[number];

export type MergeField = { name: string; description: string };

export type EmailTemplateType = {
  id: EmailTemplateId;
  label: string;
  /** When it's sent. */
  description: string;
  fields: MergeField[];
  /** Merge fields that must stay in a customised message (added at the end when left out). */
  required?: string[];
};

const CLIENT_FIELDS: MergeField[] = [
  { name: "client_first_name", description: "The client contact's first name" },
  { name: "client_name", description: "The client's organization or full name" },
  { name: "company_name", description: "Your business name" },
];
const SIGNATURE_FIELD: MergeField = {
  name: "signature",
  description: "Your signature (added at the end when you don't use it)",
};

export const EMAIL_TEMPLATE_TYPES: EmailTemplateType[] = [
  {
    id: "invoice",
    label: "Invoice",
    description: "Sent when you email an invoice. The send dialog starts with this text.",
    fields: [
      ...CLIENT_FIELDS,
      { name: "invoice_number", description: "The invoice number" },
      { name: "amount_due", description: "The amount due" },
      { name: "due_date", description: "The due date" },
      {
        name: "link",
        description: "The link to view and pay online (added at the end when you don't use it)",
      },
    ],
  },
  {
    id: "estimate",
    label: "Estimate and proposal",
    description: "Sent when you email an estimate or proposal.",
    fields: [
      ...CLIENT_FIELDS,
      { name: "estimate_number", description: "The estimate number" },
      { name: "amount_due", description: "The estimate total" },
      {
        name: "link",
        description: "The link to view and accept online (added at the end when you don't use it)",
      },
    ],
  },
  {
    id: "statement",
    label: "Client statement",
    description: "Sent when you email a client their statement.",
    fields: [
      ...CLIENT_FIELDS,
      { name: "start_date", description: "The first day of the statement" },
      { name: "end_date", description: "The last day of the statement" },
    ],
  },
  {
    id: "reminder",
    label: "Late payment reminder",
    description:
      "Sent on the reminder schedule and with Send Reminder. The subject and message are set in Settings → Reminders.",
    fields: [],
  },
  {
    id: "payment_receipt",
    label: "Payment receipt",
    description:
      "Sent to the client when they pay online, when their saved card is charged, and when you record a payment and tick “Send client a payment notification email”.",
    fields: [
      ...CLIENT_FIELDS,
      { name: "invoice_number", description: "The invoice number" },
      { name: "amount_paid", description: "The amount paid" },
      { name: "payment_date", description: "The payment date" },
      { name: "amount_outstanding", description: "What's still owed on the invoice" },
      { name: "link", description: "The link to view the invoice online" },
      SIGNATURE_FIELD,
    ],
  },
  {
    id: "payment_failed",
    label: "Failed automatic payment",
    description:
      "Sent to the client when an automatic charge of their saved card or bank account fails: once when it will be tried again 24 hours later, and again if that retry fails too (Settings → Notifications → Emails to clients).",
    fields: [
      ...CLIENT_FIELDS,
      { name: "invoice_number", description: "The invoice number" },
      { name: "amount_due", description: "The amount that was charged" },
      { name: "payment_method", description: "The saved card or bank account that was charged" },
      {
        name: "reason",
        description: "Why the payment failed, from the bank (its line is left out when unknown)",
      },
      {
        name: "next_step",
        description:
          "What happens next, in the client's language: when it will be tried again, or that they need to pay online",
      },
      { name: "retry_date", description: "When it will be tried again (empty after the last try)" },
      { name: "link", description: "The link to view and pay the invoice online" },
      SIGNATURE_FIELD,
    ],
  },
  {
    id: "credit_issued",
    label: "Credit issued",
    description: "Sent to the client when you add a credit for them.",
    fields: [
      ...CLIENT_FIELDS,
      { name: "credit_number", description: "The credit number" },
      { name: "credit_amount", description: "The credit amount" },
      { name: "credit_date", description: "The credit date" },
      { name: "account_link", description: "The client account sign-in page" },
      SIGNATURE_FIELD,
    ],
  },
  {
    id: "refund",
    label: "Refund",
    description:
      "Sent to the client when you refund an online payment (or it's refunded in Stripe) or refund a credit.",
    fields: [
      ...CLIENT_FIELDS,
      { name: "refund_amount", description: "The amount refunded" },
      { name: "refund_date", description: "The refund date" },
      {
        name: "invoice_number",
        description: "The invoice the refunded payment was for (empty for a credit refund)",
      },
      {
        name: "credit_number",
        description: "The refunded credit's number (empty for a payment refund)",
      },
      { name: "account_link", description: "The client account sign-in page" },
      SIGNATURE_FIELD,
    ],
  },
  {
    id: "comment_reply",
    label: "Reply to a client comment",
    description:
      "Sent to the client when your team replies to a comment on an invoice or estimate, or posts in a project discussion the client is invited to.",
    fields: [
      ...CLIENT_FIELDS,
      {
        name: "document",
        description: "“invoice”, “estimate” or “project”, in the client's language",
      },
      {
        name: "document_number",
        description: "The invoice or estimate number, or the project name",
      },
      { name: "project", description: "The project name (empty for invoices and estimates)" },
      { name: "comment", description: "Your reply" },
      {
        name: "link",
        description:
          "The link to the conversation (for a project, the client account sign-in page)",
      },
      SIGNATURE_FIELD,
    ],
    required: ["comment"],
  },
  {
    id: "portal_invite",
    label: "Client account invite",
    description: "Sent with Send Portal Invite on a client's page.",
    fields: [
      ...CLIENT_FIELDS,
      {
        name: "sign_in_link",
        description:
          "The one-time sign-in link (added at the end when you don't use it; never kept in the email log)",
      },
      { name: "account_link", description: "The client account sign-in page" },
      SIGNATURE_FIELD,
    ],
    required: ["sign_in_link"],
  },
];

export function emailTemplateType(id: EmailTemplateId): EmailTemplateType {
  return EMAIL_TEMPLATE_TYPES.find((t) => t.id === id)!;
}

/** FreshBooks' limits: a subject of up to 100 characters, a message of up to 4,096. */
export const TEMPLATE_SUBJECT_MAX = 100;
export const TEMPLATE_BODY_MAX = 4096;

/** One template as saved. Empty strings mean "use the built-in text" or "use the default". */
export type SavedEmailTemplate = {
  subject: string;
  body: string;
  signature: string;
  replyTo: string;
};

/** What a template resolves to: the saved text (empty = built-in) and the effective signature and reply-to. */
export type ResolvedEmailTemplate = SavedEmailTemplate & {
  /** The template's own signature, else the Settings → Email one ("" when neither is set). */
  effectiveSignature: string;
  /** The template's own reply-to, else the Settings → Email one ("" when neither is set). */
  effectiveReplyTo: string;
};

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The English text the settings page used to save as the invoice and estimate defaults. Saved
 * unchanged, it counts as the built-in text, so those emails are still translated per client.
 */
export const LEGACY_DEFAULT_TEXT = new Set([
  "New invoice {{invoice_number}} from {{company_name}}",
  "Hi {{client_first_name}},\n\nThanks for your business! Please find your invoice attached.\n\nBest,\n{{company_name}}",
  "New estimate {{estimate_number}} from {{company_name}}",
]);

function customText(value: unknown): string {
  const v = text(value);
  return !v.trim() || LEGACY_DEFAULT_TEXT.has(v.trim()) ? "" : v;
}

/** The saved `templates` map, cleaned: only known ids and string fields. */
export function savedTemplates(
  emails: unknown,
): Partial<Record<EmailTemplateId, SavedEmailTemplate>> {
  const map = isRecord(emails) && isRecord(emails.templates) ? emails.templates : {};
  const out: Partial<Record<EmailTemplateId, SavedEmailTemplate>> = {};
  for (const id of EMAIL_TEMPLATE_IDS) {
    const t = isRecord(map[id]) ? map[id] : {};
    out[id] = {
      subject: text(t.subject),
      body: text(t.body),
      signature: text(t.signature),
      replyTo: text(t.replyTo),
    };
  }
  return out;
}

/**
 * One template from the full settings object (`readSettings()` on the server, `/api/settings` in
 * the browser). Subject and body are "" when the built-in text is used.
 */
export function resolveEmailTemplate(
  settings: Record<string, unknown>,
  id: EmailTemplateId,
): ResolvedEmailTemplate {
  const emails = isRecord(settings.emails) ? settings.emails : {};
  const own = savedTemplates(emails)[id]!;
  let subject = own.subject;
  let body = own.body;
  if (id === "invoice") {
    subject = customText(emails.defaultSubject);
    body = customText(emails.defaultMessage);
  } else if (id === "estimate") {
    subject = customText(emails.defaultEstimateSubject ?? emails.estimateSubject);
    body = customText(emails.defaultEstimateMessage ?? emails.estimateMessage);
  } else if (id === "reminder") {
    const r = isRecord(settings.reminders) ? settings.reminders : {};
    const s = text(r.subject).trim();
    const b = text(r.body);
    subject = s && s !== DEFAULT_REMINDER_SUBJECT ? s : "";
    body = b.trim() && b.trim() !== DEFAULT_REMINDER_BODY.trim() ? b : "";
  }
  const signature = own.signature.trim() ? own.signature : text(emails.emailSignature);
  const replyTo = own.replyTo.trim() || text(emails.replyToEmail).trim();
  return {
    subject,
    body,
    signature: own.signature,
    replyTo: own.replyTo,
    effectiveSignature: signature.trim() ? signature.replace(/\s+$/, "") : "",
    effectiveReplyTo: replyTo,
  };
}

/**
 * Merge fields whose line is left out when they're empty (no link without APP_URL, no reason when
 * the bank gave none).
 */
const LINE_FIELDS = new Set(["link", "account_link", "reason"]);

/**
 * Fills {{merge_fields}} (case-insensitive, spaces allowed inside the braces). A line built around
 * an empty link is left out; any other unknown or empty field becomes "", so a typo never
 * reaches the client.
 */
export function fillEmailTemplate(template: string, vars: Record<string, string>): string {
  const re = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
  const lines = template.split("\n").filter((line) => {
    for (const m of line.matchAll(re)) {
      const k = m[1].toLowerCase();
      if (LINE_FIELDS.has(k) && !vars[k]) return false;
    }
    return true;
  });
  return lines
    .join("\n")
    .replaceAll(re, (_m, key: string) => vars[key.toLowerCase()] ?? "")
    .replaceAll(/[ \t]+$/gm, "")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when the template text uses this merge field. */
export function usesField(template: string, name: string): boolean {
  return new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, "i").test(template);
}

/**
 * Adds the signature at the end of a message, unless the message placed it with {{signature}}
 * (already filled in) or already ends with it.
 */
export function appendSignature(body: string, signature: string): string {
  const sig = signature.trim();
  const trimmed = body.replace(/\s+$/, "");
  if (!sig || trimmed.endsWith(sig)) return trimmed;
  return trimmed ? `${trimmed}\n\n${sig}` : sig;
}
