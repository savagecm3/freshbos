// Settings → Email → Email templates: subject, message, signature and reply-to for every email sent to
// clients, with the merge fields each one takes (FreshBooks: Settings → Emails & Templates). Empty
// fields send the built-in text, translated into each client's language. See
// src/shared/email-templates.ts for how a template is stored and used.
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Field, TextField } from "../../components/form-bits";
import { defaultClientEmail, defaultDocumentEmail } from "../../../shared/document-i18n";
import {
  EMAIL_TEMPLATE_TYPES,
  TEMPLATE_BODY_MAX,
  TEMPLATE_SUBJECT_MAX,
  emailTemplateType,
} from "../../../shared/email-templates";
import type { EmailTemplateId, SavedEmailTemplate } from "../../../shared/email-templates";

/** The emails settings form fields this editor reads and writes. */
export type EmailTemplateForm = {
  defaultSubject: string;
  defaultMessage: string;
  defaultEstimateSubject: string;
  defaultEstimateMessage: string;
  templates: Partial<Record<EmailTemplateId, SavedEmailTemplate>>;
};

const EMPTY: SavedEmailTemplate = { subject: "", body: "", signature: "", replyTo: "" };

/** The built-in text in English, with its merge fields, shown when a template is left empty. */
export function builtInTemplate(id: EmailTemplateId): { subject: string; body: string } {
  const doc = (kind: "invoice" | "estimate" | "statement", number: string) => {
    const e = defaultDocumentEmail({
      language: "en",
      kind,
      number,
      businessName: "{{company_name}}",
      recipientName: "{{client_first_name}}",
    });
    return { subject: e.subject, body: e.message };
  };
  switch (id) {
    case "invoice":
      return doc("invoice", "{{invoice_number}}");
    case "estimate":
      return doc("estimate", "{{estimate_number}}");
    case "statement":
      return doc("statement", "");
    case "reminder":
      return { subject: "", body: "" };
    default:
      return defaultClientEmail({ language: "en", kind: id });
  }
}

/** Subject and message of a type, wherever they're stored. */
function textOf(form: EmailTemplateForm, id: EmailTemplateId): { subject: string; body: string } {
  if (id === "invoice") return { subject: form.defaultSubject, body: form.defaultMessage };
  if (id === "estimate")
    return { subject: form.defaultEstimateSubject, body: form.defaultEstimateMessage };
  const t = form.templates[id] ?? EMPTY;
  return { subject: t.subject, body: t.body };
}

function withText(
  form: EmailTemplateForm,
  id: EmailTemplateId,
  patch: Partial<SavedEmailTemplate>,
): EmailTemplateForm {
  if (id === "invoice" && (patch.subject !== undefined || patch.body !== undefined)) {
    const { subject, body, ...rest } = patch;
    form = {
      ...form,
      ...(subject !== undefined ? { defaultSubject: subject } : {}),
      ...(body !== undefined ? { defaultMessage: body } : {}),
    };
    patch = rest;
  }
  if (id === "estimate" && (patch.subject !== undefined || patch.body !== undefined)) {
    const { subject, body, ...rest } = patch;
    form = {
      ...form,
      ...(subject !== undefined ? { defaultEstimateSubject: subject } : {}),
      ...(body !== undefined ? { defaultEstimateMessage: body } : {}),
    };
    patch = rest;
  }
  if (Object.keys(patch).length === 0) return form;
  return {
    ...form,
    templates: { ...form.templates, [id]: { ...EMPTY, ...form.templates[id], ...patch } },
  };
}

function isCustomised(form: EmailTemplateForm, id: EmailTemplateId): boolean {
  const { subject, body } = textOf(form, id);
  const t = form.templates[id] ?? EMPTY;
  return Boolean(subject.trim() || body.trim() || t.signature.trim() || t.replyTo.trim());
}

export function EmailTemplatesEditor({
  form,
  onChange,
  globalSignature,
  globalReplyTo,
}: {
  form: EmailTemplateForm;
  onChange: (next: EmailTemplateForm) => void;
  globalSignature: string;
  globalReplyTo: string;
}) {
  const [selected, setSelected] = useState<EmailTemplateId>("invoice");
  const type = emailTemplateType(selected);
  const { subject, body } = textOf(form, selected);
  const own = form.templates[selected] ?? EMPTY;
  const builtIn = builtInTemplate(selected);
  const update = (patch: Partial<SavedEmailTemplate>) => onChange(withText(form, selected, patch));
  const isReminder = selected === "reminder";

  return (
    <div className="email-templates" style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
      <nav
        aria-label="Email types"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 2,
          minWidth: 200,
          flex: "0 0 200px",
        }}
      >
        {EMAIL_TEMPLATE_TYPES.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSelected(t.id)}
            aria-current={t.id === selected ? "true" : undefined}
            style={{
              textAlign: "left",
              border: 0,
              borderRadius: 6,
              padding: "7px 10px",
              cursor: "pointer",
              fontSize: 13.5,
              background: t.id === selected ? "#eaf2fd" : "transparent",
              color: t.id === selected ? "var(--accent)" : "#213343",
              fontWeight: t.id === selected ? 700 : 500,
              display: "flex",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span>{t.label}</span>
            {isCustomised(form, t.id) ? (
              <span style={{ fontSize: 11, color: "#556b82", fontWeight: 600 }}>Edited</span>
            ) : null}
          </button>
        ))}
      </nav>

      <div style={{ flex: "1 1 380px", display: "flex", flexDirection: "column", gap: 12 }}>
        <div>
          <div style={{ fontWeight: 700, color: "#18294a", fontSize: 15 }}>{type.label}</div>
          <div style={{ fontSize: 13, color: "#556b82", marginTop: 2 }}>{type.description}</div>
        </div>

        {isReminder ? (
          <div style={{ fontSize: 13, color: "#475569" }}>
            Edit the reminder subject and message, and see its merge fields, in{" "}
            <Link
              to="/settings/$section"
              params={{ section: "reminders" }}
              style={{ color: "var(--accent)", fontWeight: 600 }}
            >
              Settings → Reminders
            </Link>
            . Its signature and reply-to are here.
          </div>
        ) : (
          <>
            <div style={{ fontSize: 13, color: "#475569", lineHeight: 1.5 }}>
              Leave the subject or message empty to send the built-in text (shown greyed out),
              translated into each client&apos;s language. Text you write is sent as written, in
              every language.
            </div>
            <div className="form-grid">
              <TextField
                label={`Subject (up to ${TEMPLATE_SUBJECT_MAX} characters)`}
                value={subject}
                onChange={(v) => update({ subject: v.slice(0, TEMPLATE_SUBJECT_MAX) })}
                placeholder={builtIn.subject}
                full
              />
              <Field label="Message" full>
                <textarea
                  className="input"
                  style={{ minHeight: 170 }}
                  value={body}
                  maxLength={TEMPLATE_BODY_MAX}
                  placeholder={builtIn.body}
                  onChange={(e) => update({ body: e.target.value })}
                />
              </Field>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn"
                disabled={Boolean(subject || body) || !builtIn.body}
                onClick={() => update({ subject: builtIn.subject, body: builtIn.body })}
              >
                Start from the built-in text
              </button>
              <button
                type="button"
                className="btn"
                disabled={!subject && !body}
                onClick={() => update({ subject: "", body: "" })}
              >
                Use the built-in text
              </button>
            </div>
            <div className="email-placeholders" aria-label={`Merge fields for ${type.label}`}>
              <div style={{ fontWeight: 600, color: "#18294a", marginBottom: 6 }}>
                Merge fields, filled in when the email is sent
              </div>
              <dl>
                {type.fields.map((f) => (
                  <div key={f.name}>
                    <dt>
                      <code>{`{{${f.name}}}`}</code>
                    </dt>
                    <dd>{f.description}</dd>
                  </div>
                ))}
              </dl>
              <div style={{ marginTop: 6 }}>
                Anything else in double braces is left out of the email.
                {type.required?.length
                  ? ` ${type.required.map((r) => `{{${r}}}`).join(", ")} is always included: it's added at the end when your message leaves it out.`
                  : ""}
              </div>
            </div>
          </>
        )}

        <div className="form-grid">
          <Field
            label="Signature"
            full
            hint={
              globalSignature.trim()
                ? "Empty: the email signature above."
                : "Empty: the email signature above, or your business name when there's none."
            }
          >
            <textarea
              className="input"
              style={{ minHeight: 60 }}
              value={own.signature}
              placeholder={globalSignature}
              onChange={(e) => update({ signature: e.target.value })}
            />
          </Field>
          <TextField
            label="Reply-to address"
            value={own.replyTo}
            onChange={(v) => update({ replyTo: v })}
            type="email"
            placeholder={globalReplyTo || "The Reply-To address above"}
            full
          />
        </div>
      </div>
    </div>
  );
}
