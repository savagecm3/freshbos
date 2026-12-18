import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Mail, Paperclip, Send, X } from "lucide-react";
import { useToast } from "../toast";
import { useBusinessProfile } from "../../lib/business";
import { apiGet } from "../../lib/api";
import { useSession } from "../../lib/session";
import {
  defaultDocumentEmail,
  documentEmailAmount,
  resolveDocumentLocale,
} from "../../../shared/document-i18n";
import type { DocumentEmailKind } from "../../../shared/document-i18n";

/** Email defaults from Settings → Email (GET /api/emails/templates). */
type EmailTemplates = {
  invoiceSubject: string;
  invoiceMessage: string;
  estimateSubject: string;
  estimateMessage: string;
  statementSubject?: string;
  statementMessage?: string;
  signature: string;
  /** Each type's signature (its template's own, else the one in Settings → Email). */
  signatures?: Partial<Record<"invoice" | "estimate" | "statement", string>>;
  ccSelf: boolean;
  attachPdf: boolean;
};

export type SendEmailPayload = {
  to: string;
  cc: string;
  subject: string;
  message: string;
  attachPdf: boolean;
  /** Send the document's attached files with the email (unset: the server sends them with the PDF). */
  includeAttachments?: boolean;
};

export interface SendEmailModalProps {
  open: boolean;
  onClose: () => void;
  documentType?: "Invoice" | "Estimate" | "Proposal" | "Statement" | "Credit Note";
  documentNumber?: string;
  /** The client's email on file. Never substitute another address: leave empty so the user types one. */
  recipientEmail?: string;
  recipientName?: string;
  amountFormatted?: string;
  /** The amount and currency behind `amountFormatted`: the built-in message formats them the way the client reads numbers. */
  amount?: number | string | null;
  currencyCode?: string | null;
  /** The client's language: the built-in subject and message are written in it (FreshBooks parity). */
  language?: string | null;
  defaultSubject?: string;
  defaultMessage?: string;
  /** How many files are attached to the document; when any, the dialog offers to include them. */
  attachmentCount?: number;
  /**
   * The client the document is for: the dialog lists their contacts to tick for To and Cc (FreshBooks:
   * choose which of the client's contacts get the email).
   */
  clientSourceId?: string | null;
  /**
   * Performs the send. Must throw on failure. May return the server response; when it contains an
   * email record whose status isn't "sent", the modal reports the failure instead of success.
   */
  onSent?: (payload: SendEmailPayload) => void | Promise<unknown>;
}

type EmailRecord = {
  status?: string;
  previewUrl?: string | null;
  deliveryDetail?: string;
  rawJson?: { preview_url?: string | null; delivery_detail?: string; status?: string };
};

/** Turn an error thrown by apiSend (e.g. `503 Service Unavailable: {"error":"..."}`) into a readable message. */
export function emailErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err ?? "");
  const jsonStart = text.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart)) as { error?: unknown; message?: unknown };
      const msg = parsed.error ?? parsed.message;
      if (typeof msg === "string" && msg.trim()) return msg;
    } catch {
      // not JSON
    }
  }
  return text || "Failed to send email";
}

/** Find the email record in a send response (`{ email }`, `{ data }` or the record itself). */
function extractEmailRecord(res: unknown): EmailRecord | null {
  if (!res || typeof res !== "object") return null;
  const r = res as Record<string, unknown>;
  const candidate = (r.email ?? r.data ?? r) as Record<string, unknown> | undefined;
  if (!candidate || typeof candidate !== "object") return null;
  if (!("status" in candidate) && !("previewUrl" in candidate)) return null;
  return candidate as EmailRecord;
}

/**
 * Throws when a send response says the email wasn't delivered (e.g. stored in the local outbox
 * because SMTP failed or isn't configured). Returns the email record when it was delivered.
 */
export function assertEmailDelivered(res: unknown): EmailRecord | null {
  const email = extractEmailRecord(res);
  if (!email) return null;
  const status = String(email.status ?? email.rawJson?.status ?? "").toLowerCase();
  if (status && status !== "sent" && status !== "delivered") {
    const detail = email.deliveryDetail ?? email.rawJson?.delivery_detail;
    throw new Error(
      detail
        ? `The email was not delivered: ${detail}`
        : "The email was not delivered. Check your email settings in Settings → Email.",
    );
  }
  return email;
}

/** A client's contacts with an email address (the primary first), for the To / Cc checklist. */
export function clientEmailContacts(
  client: Record<string, unknown> | null | undefined,
): Array<{ name: string; email: string }> {
  const out: Array<{ name: string; email: string }> = [];
  const add = (first: unknown, last: unknown, email: unknown) => {
    const e = typeof email === "string" ? email.trim() : "";
    if (!e || out.some((c) => c.email.toLowerCase() === e.toLowerCase())) return;
    out.push({ name: [first, last].filter((x) => typeof x === "string" && x).join(" "), email: e });
  };
  if (!client) return out;
  add(client.firstName, client.lastName, client.email);
  const list = Array.isArray(client.contacts)
    ? (client.contacts as Array<Record<string, unknown>>)
    : [];
  for (const c of [...list].sort(
    (a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)),
  ))
    add(c.firstName ?? c.fname, c.lastName ?? c.lname, c.email);
  return out;
}

function addressList(value: string): string[] {
  return value
    .split(/[,;]/)
    .map((a) => a.trim())
    .filter(Boolean);
}

/** Whether a comma-separated address list has `email` (case-insensitive). */
export function hasAddress(list: string, email: string): boolean {
  return addressList(list).some((a) => a.toLowerCase() === email.toLowerCase());
}

/** Adds `email` to, or removes it from, a comma-separated address list. */
export function toggleAddress(list: string, email: string, on: boolean): string {
  const rest = addressList(list).filter((a) => a.toLowerCase() !== email.toLowerCase());
  return (on ? [...rest, email] : rest).join(", ");
}

const EMAIL_KINDS: Record<string, DocumentEmailKind> = {
  Invoice: "invoice",
  Estimate: "estimate",
  Proposal: "proposal",
  Statement: "statement",
  "Credit Note": "credit_note",
};

/**
 * Email dialog used to send invoices, estimates, proposals and statements:
 * To, Cc, Subject, Message and an "Attach PDF" checkbox.
 */
export function SendEmailModal({
  open,
  onClose,
  documentType = "Invoice",
  documentNumber = "",
  recipientEmail = "",
  recipientName = "",
  amountFormatted = "",
  amount,
  currencyCode,
  language,
  defaultSubject,
  defaultMessage,
  attachmentCount,
  clientSourceId,
  onSent,
}: SendEmailModalProps) {
  const toast = useToast();
  const qc = useQueryClient();
  const business = useBusinessProfile();
  const businessName = business.name.trim();

  const selfEmail = useSession().state?.user?.email ?? "";
  // Invoices, estimates and statements use their templates from Settings → Email; the server fills
  // in {{merge fields}} on send. An empty template means the built-in text in the client's language.
  const templateKind =
    documentType === "Invoice"
      ? "invoice"
      : documentType === "Estimate" || documentType === "Proposal"
        ? "estimate"
        : documentType === "Statement"
          ? "statement"
          : null;
  const templatesQuery = useQuery({
    queryKey: ["email-templates"],
    queryFn: async () => (await apiGet<{ data: EmailTemplates }>("/api/emails/templates")).data,
    enabled: open,
    staleTime: 60_000,
    meta: { silentError: true },
  });
  const templates = templatesQuery.data;
  const contactsQuery = useQuery({
    queryKey: ["resources", "clients", clientSourceId, "email-contacts"],
    queryFn: async () =>
      clientEmailContacts(
        (
          await apiGet<{ data?: Record<string, unknown> }>(
            `/api/resources/clients/${encodeURIComponent(clientSourceId ?? "")}`,
          )
        ).data,
      ),
    enabled: open && Boolean(clientSourceId),
    staleTime: 30_000,
    meta: { silentError: true },
  });
  const contacts = contactsQuery.data ?? [];
  const builtIn = defaultDocumentEmail({
    // The client's language, or the business's when the client has none.
    language: resolveDocumentLocale({ clientLanguage: language, businessLocale: business.locale })
      .language,
    kind: EMAIL_KINDS[documentType] ?? "invoice",
    number: documentNumber,
    amount:
      amount != null && currencyCode
        ? documentEmailAmount({
            amount: Number(amount),
            currencyCode,
            clientLanguage: language,
            businessLocale: business.locale,
            fallback: amountFormatted,
          })
        : amountFormatted,
    businessName,
    recipientName,
  });

  const initialSubject = () => {
    const saved =
      templateKind === "invoice"
        ? templates?.invoiceSubject
        : templateKind === "estimate"
          ? templates?.estimateSubject
          : templateKind === "statement"
            ? templates?.statementSubject
            : "";
    return defaultSubject || saved?.trim() || builtIn.subject;
  };
  const initialMessage = () => {
    const saved =
      templateKind === "invoice"
        ? templates?.invoiceMessage
        : templateKind === "estimate"
          ? templates?.estimateMessage
          : templateKind === "statement"
            ? templates?.statementMessage
            : "";
    const base = defaultMessage || saved?.trim() || builtIn.message;
    const signature = (
      (templateKind ? templates?.signatures?.[templateKind] : undefined) ?? templates?.signature
    )?.trim();
    return signature && !base.includes(signature) ? `${base}\n\n${signature}` : base;
  };
  const initialCc = () => (templates?.ccSelf && selfEmail ? selfEmail : "");
  const initialAttachPdf = () => templates?.attachPdf ?? true;

  const [to, setTo] = useState(recipientEmail);
  const [cc, setCc] = useState(initialCc);
  const [subject, setSubject] = useState(initialSubject);
  const [message, setMessage] = useState(initialMessage);
  const [attachPdf, setAttachPdf] = useState(initialAttachPdf);
  const [includeAttachments, setIncludeAttachments] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentResult, setSentResult] = useState<{ previewUrl?: string | null } | null>(null);

  // Reset the form whenever the dialog opens or the document/recipient changes, so stale values
  // captured on first render (before the client or business profile loaded) never stick.
  useEffect(() => {
    if (!open) return;
    setTo(recipientEmail);
    setCc(initialCc());
    setSubject(initialSubject());
    setMessage(initialMessage());
    setAttachPdf(initialAttachPdf());
    setIncludeAttachments(true);
    setError(null);
    setSentResult(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    recipientEmail,
    recipientName,
    documentType,
    documentNumber,
    amountFormatted,
    amount,
    currencyCode,
    defaultSubject,
    defaultMessage,
    businessName,
    templates,
    selfEmail,
  ]);

  if (!open) return null;

  const handleClose = () => {
    setSentResult(null);
    setError(null);
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!to.trim()) {
      setError("Please enter a recipient email address.");
      return;
    }
    setSending(true);
    setError(null);
    try {
      let email: EmailRecord | null = null;

      if (onSent) {
        const res = await onSent({
          to: to.trim(),
          cc: cc.trim(),
          subject,
          message,
          attachPdf,
          includeAttachments: attachmentCount === undefined ? undefined : includeAttachments,
        });
        email = assertEmailDelivered(res);
      } else {
        const resp = await fetch("/api/emails/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            entityType: documentType.toLowerCase(),
            entitySourceId: documentNumber || null,
            toEmail: to.trim(),
            ccEmail: cc.trim() || null,
            subject,
            body: message,
            attachPdf,
          }),
        });
        const json = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          data?: unknown;
        };
        if (!resp.ok || json.ok === false) {
          throw new Error(json.error || `Failed to send email (HTTP ${resp.status})`);
        }
        email = assertEmailDelivered(json);
      }

      await qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      await qc.invalidateQueries({ queryKey: ["emails"] });

      toast(
        `${documentType}${documentNumber ? ` ${documentNumber}` : ""} sent to ${to.trim()}`,
        "success",
      );

      const previewUrl = email?.previewUrl ?? email?.rawJson?.preview_url ?? null;
      if (previewUrl) {
        // Only a development mail transport returns a preview link.
        setSentResult({ previewUrl });
      } else {
        handleClose();
      }
    } catch (err) {
      const msg = emailErrorMessage(err);
      setError(msg);
      toast(msg, "error");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => e.target === e.currentTarget && handleClose()}
    >
      <div className="modal" style={{ width: 540 }}>
        <div className="modal-head">
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <Mail size={18} style={{ color: "var(--accent)" }} />
            <h3>
              Send {documentType} {documentNumber}
            </h3>
          </div>
          <button type="button" className="icon-x" onClick={handleClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>

        {sentResult ? (
          <div>
            <div
              className="modal-body"
              style={{ display: "flex", flexDirection: "column", gap: 14 }}
            >
              <div
                style={{
                  background: "#f0fdf4",
                  border: "1px solid #86efac",
                  borderRadius: 8,
                  padding: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    color: "#15803d",
                    fontWeight: 700,
                    fontSize: 15,
                  }}
                >
                  <Check size={18} />
                  <span>Email sent to {to}</span>
                </div>
                <div style={{ fontSize: 13, color: "#166534", lineHeight: 1.5 }}>
                  Your mail server returned a preview link for this message (development mail
                  transport).
                </div>
                {sentResult.previewUrl && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      marginTop: 4,
                      flexWrap: "wrap",
                    }}
                  >
                    <a
                      href={sentResult.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        textDecoration: "none",
                      }}
                    >
                      <ExternalLink size={14} /> Open email preview
                    </a>
                  </div>
                )}
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn primary" onClick={handleClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit}>
            <div className="modal-body">
              {error && (
                <div
                  role="alert"
                  style={{
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#b91c1c",
                    borderRadius: 6,
                    padding: "10px 12px",
                    fontSize: 13,
                    marginBottom: 12,
                  }}
                >
                  {error}
                  {/not configured|SMTP/i.test(error) && (
                    <>
                      {" "}
                      <a href="/settings" style={{ color: "inherit", textDecoration: "underline" }}>
                        Open Settings
                      </a>
                    </>
                  )}
                </div>
              )}

              {contacts.length > 1 ? (
                <fieldset
                  className="field"
                  style={{ border: "none", padding: 0, margin: "0 0 12px" }}
                >
                  <legend style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
                    Client contacts
                  </legend>
                  <div
                    style={{
                      display: "grid",
                      gap: 4,
                      border: "1px solid var(--border)",
                      borderRadius: 6,
                      padding: "6px 10px",
                    }}
                  >
                    {contacts.map((c) => (
                      <div
                        key={c.email}
                        style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}
                      >
                        <span style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
                          {c.name ? <strong>{c.name}</strong> : null} {c.email}
                        </span>
                        <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                          <input
                            type="checkbox"
                            className="ui-checkbox"
                            aria-label={`Send to ${c.email}`}
                            checked={hasAddress(to, c.email)}
                            onChange={(e) => {
                              setTo((v) => toggleAddress(v, c.email, e.target.checked));
                              if (e.target.checked) setCc((v) => toggleAddress(v, c.email, false));
                            }}
                          />
                          To
                        </label>
                        <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                          <input
                            type="checkbox"
                            className="ui-checkbox"
                            aria-label={`Cc ${c.email}`}
                            checked={hasAddress(cc, c.email)}
                            onChange={(e) => {
                              setCc((v) => toggleAddress(v, c.email, e.target.checked));
                              if (e.target.checked) setTo((v) => toggleAddress(v, c.email, false));
                            }}
                          />
                          Cc
                        </label>
                      </div>
                    ))}
                  </div>
                </fieldset>
              ) : null}

              <div className="field">
                <label className="req">To</label>
                <input
                  className="input"
                  type="text"
                  required
                  placeholder="client@example.com"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                />
              </div>

              <div className="field">
                <label>Cc</label>
                <input
                  className="input"
                  type="text"
                  placeholder="accounting@example.com"
                  value={cc}
                  onChange={(e) => setCc(e.target.value)}
                />
              </div>

              <div className="field">
                <label className="req">Subject</label>
                <input
                  className="input"
                  type="text"
                  required
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>

              <div className="field">
                <label>Personal Message</label>
                <textarea
                  className="input"
                  style={{ minHeight: 120 }}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                />
                {templateKind && /\{\{\s*[a-z_]+\s*\}\}/.test(`${subject} ${message}`) ? (
                  <span className="field-hint">
                    Variables like {"{{client_first_name}}"} are filled in when the email is sent.
                  </span>
                ) : null}
              </div>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 9,
                  cursor: "pointer",
                  fontSize: 13.5,
                  fontWeight: 500,
                  padding: "8px 12px",
                  background: "#f8fafc",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                }}
              >
                <input
                  type="checkbox"
                  className="ui-checkbox"
                  checked={attachPdf}
                  onChange={(e) => setAttachPdf(e.target.checked)}
                />
                <Paperclip size={15} style={{ color: "var(--text-muted)" }} />
                <span>Attach {documentType} as a PDF</span>
              </label>
              {attachmentCount ? (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 9,
                    cursor: "pointer",
                    fontSize: 13.5,
                    fontWeight: 500,
                    padding: "8px 12px",
                    marginTop: 8,
                    background: "#f8fafc",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                  }}
                >
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={includeAttachments}
                    onChange={(e) => setIncludeAttachments(e.target.checked)}
                  />
                  <Paperclip size={15} style={{ color: "var(--text-muted)" }} />
                  <span>
                    Include {attachmentCount} {attachmentCount === 1 ? "attachment" : "attachments"}
                  </span>
                </label>
              ) : null}
            </div>

            <div className="modal-foot">
              <button type="button" className="btn" onClick={handleClose}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={sending}>
                <Send size={15} />
                {sending ? "Sending…" : `Send ${documentType}`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
