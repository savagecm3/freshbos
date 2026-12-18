import { describe, expect, it } from "vite-plus/test";
import { defaultClientEmail, DOCUMENT_LANGUAGES } from "./document-i18n";
import {
  appendSignature,
  EMAIL_TEMPLATE_TYPES,
  fillEmailTemplate,
  resolveEmailTemplate,
} from "./email-templates";

describe("resolveEmailTemplate", () => {
  it("reads each type from where it's stored, with the Settings → Email signature and reply-to as defaults", () => {
    const settings = {
      emails: {
        defaultSubject: "Invoice {{invoice_number}}",
        emailSignature: "The Acme team",
        replyToEmail: "hello@example.com",
        templates: {
          refund: { subject: "Refund", signature: "Billing", replyTo: "b@example.com" },
        },
      },
      reminders: { subject: "Pay up: {{invoice_number}}" },
    };
    expect(resolveEmailTemplate(settings, "invoice")).toMatchObject({
      subject: "Invoice {{invoice_number}}",
      body: "",
      effectiveSignature: "The Acme team",
      effectiveReplyTo: "hello@example.com",
    });
    expect(resolveEmailTemplate(settings, "refund")).toMatchObject({
      subject: "Refund",
      effectiveSignature: "Billing",
      effectiveReplyTo: "b@example.com",
    });
    expect(resolveEmailTemplate(settings, "reminder").subject).toBe("Pay up: {{invoice_number}}");
  });

  it("treats the English text the settings page used to save as the built-in text", () => {
    const t = resolveEmailTemplate(
      { emails: { defaultSubject: "New invoice {{invoice_number}} from {{company_name}}" } },
      "invoice",
    );
    expect(t.subject).toBe("");
  });
});

describe("fillEmailTemplate", () => {
  it("fills merge fields, drops lines around an empty link and blanks unknown fields", () => {
    expect(
      fillEmailTemplate("Hi {{ client_first_name }},\n\nView: {{link}}\n\nBye {{nope}}", {
        client_first_name: "Sam",
        link: "",
      }),
    ).toBe("Hi Sam,\n\nBye");
  });

  it("never fills merge fields inside a value", () => {
    expect(fillEmailTemplate("{{comment}}", { comment: "{{link}} stays", link: "x" })).toBe(
      "{{link}} stays",
    );
  });
});

describe("appendSignature", () => {
  it("adds the signature once", () => {
    expect(appendSignature("Hello", "Acme")).toBe("Hello\n\nAcme");
    expect(appendSignature("Hello\n\nAcme\n", "Acme")).toBe("Hello\n\nAcme");
    expect(appendSignature("Hello", "")).toBe("Hello");
  });
});

describe("built-in client emails", () => {
  it("only use merge fields their template documents, in every language", () => {
    const kinds = [
      "payment_receipt",
      "payment_failed",
      "credit_issued",
      "refund",
      "comment_reply",
      "portal_invite",
    ] as const;
    for (const kind of kinds) {
      const documented = new Set(
        EMAIL_TEMPLATE_TYPES.find((t) => t.id === kind)!.fields.map((f) => f.name),
      );
      for (const language of DOCUMENT_LANGUAGES) {
        const { subject, body } = defaultClientEmail({ language, kind, refundOf: "credit" });
        for (const m of `${subject}\n${body}`.matchAll(/\{\{(\w+)\}\}/g))
          expect(documented, `${kind} ${language}: {{${m[1]}}}`).toContain(m[1]);
      }
    }
  });
});
