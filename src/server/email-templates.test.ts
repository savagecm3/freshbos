import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clients, estimates, invoices } from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  vi.unstubAllGlobals();
});

async function setupWithEmail() {
  t = createTestApp({
    vars: { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test", EMAIL_FROM: "billing@example.com" },
  });
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<Record<string, any>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `msg_${sent.length}` }), { status: 200 });
    }),
  );
  t.db
    .insert(clients)
    .values({
      sourceId: "c1",
      organization: "Client Co",
      firstName: "Jane",
      email: "jane@example.com",
      rawJson: {},
    })
    .run();
  t.db
    .insert(invoices)
    .values({
      sourceId: "i1",
      invoiceNumber: "0042",
      clientSourceId: "c1",
      status: "draft",
      amount: "10.00",
      rawJson: {},
    })
    .run();
  return { t, sent };
}

describe("email templates", () => {
  it("serves the Settings templates to the send dialog and fills variables on send", async () => {
    const { t, sent } = await setupWithEmail();
    expect(
      (
        await t.request("PUT", "/api/settings/emails", {
          defaultSubject: "Invoice {{invoice_number}} for {{client_first_name}}",
          defaultEstimateSubject: "Estimate {{estimate_number}}",
          emailSignature: "— Acme",
          attachPdf: false,
        })
      ).status,
    ).toBe(200);
    const templates = await t.request("GET", "/api/emails/templates");
    expect(templates.json.data).toMatchObject({
      invoiceSubject: "Invoice {{invoice_number}} for {{client_first_name}}",
      estimateSubject: "Estimate {{estimate_number}}",
      signature: "— Acme",
      attachPdf: false,
      ccSelf: false,
    });

    const res = await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      toEmail: "jane@example.com",
      subject: "Invoice {{invoice_number}} for {{client_first_name}}",
      body: "Hi {{client_first_name}}, see {{invoice_number}} from {{company_name}}.",
      attachPdf: false,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe("Invoice 0042 for Jane");
    // The client-portal link is added (Stripe isn't set up, so it's a "view" link, not "Pay now"),
    // and the footer links to the client account's sign-in page.
    expect(sent[0].text).toMatch(
      new RegExp(
        `^Hi Jane, see 0042 from ${TEST_BUSINESS.name}\\.\\n\\nView invoice 0042 online at\\nhttps://books\\.example\\.com/view/invoice/[A-Za-z0-9_-]{20,}\\n\\n--\\nSee all your invoices, estimates and payments from ${TEST_BUSINESS.name} in your client account:\\nhttps://books\\.example\\.com/portal$`,
      ),
    );
  });

  it("links to the portal, leaves unknown placeholders out, and uses the built-in text without a template", async () => {
    const { t, sent } = await setupWithEmail();
    // Fresh install: no saved template, so the email uses the built-in text in the client's language.
    expect((await t.request("GET", "/api/settings/emails")).json.defaultSubject).toBe("");
    expect(
      (
        await t.request("POST", "/api/emails/send", {
          entityType: "invoice",
          entitySourceId: "i1",
          attachPdf: false,
        })
      ).status,
    ).toBe(200);
    expect(sent[0].subject).toContain("0042");
    expect(sent[0].text).not.toMatch(/\{\{/);
    // The portal link is added to the built-in text too.
    expect(sent[0].text).toMatch(
      /View invoice 0042 online at\nhttps:\/\/books\.example\.com\/view\/invoice\//,
    );

    // A saved template with {{amount_due}} is filled in.
    await t.request("PUT", "/api/settings/emails", {
      defaultMessage: "Here's invoice {{invoice_number}} for {{amount_due}}.",
    });
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      attachPdf: false,
    });
    expect(sent[1].text).toContain("Here's invoice 0042 for $10.00.");

    // {{link}} puts the link where the message says (and it isn't added twice); unknown names vanish.
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      subject: "Invoice {{invoice_number}} {{unknown_var}}",
      body: "Pay here: {{link}} {{ Nope }}\n\n— Acme",
      attachPdf: false,
    });
    expect(sent[2].subject).toBe("Invoice 0042");
    expect(sent[2].text).not.toMatch(/\{\{|unknown_var|Nope/);
    expect(sent[2].text.match(/https:\/\/books\.example\.com\/view\/invoice\//g)).toHaveLength(1);
    // The same token as the share link, so the client lands on this invoice.
    const share = await t.request("GET", "/api/invoices/i1/share-link");
    expect(sent[2].text).toContain(share.json.url);

    // With Stripe ready, the line says "Pay now".
    await t.request("PUT", "/api/settings/payments", {
      stripe: true,
      stripeSecretKey: "sk_test_abcdef123456",
      stripeWebhookSecret: "whsec_abcdef123456",
    });
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      body: "Hi",
      attachPdf: false,
    });
    expect(sent[3].text).toMatch(/^Hi\n\nPay now: view and pay invoice 0042 online at\nhttps:/);

    // Custom (non-document) emails lose stray placeholders too.
    await t.request("POST", "/api/emails/send", {
      entityType: "custom",
      toEmail: "jane@example.com",
      subject: "Hello {{x}}",
      body: "Hi {{client_first_name}}, thanks",
    });
    expect(sent[4].subject).toBe("Hello");
    expect(sent[4].text).toBe("Hi, thanks");
  });

  it("attaches the client statement for the chosen period, and refuses to send without a requested PDF", async () => {
    const { t, sent } = await setupWithEmail();
    const ok = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "c1",
      entitySourceId: "c1",
      toEmail: "jane@example.com",
      subject: "Your statement",
      body: "Attached.",
      attachPdf: true,
      periodStart: "2026-01-01",
      periodEnd: "2026-06-30",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.clientSourceId).toBe("c1");
    expect(sent[0].attachments[0].filename).toBe("Statement-2026-06-30.pdf");

    const missing = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "nope",
      toEmail: "jane@example.com",
      subject: "Your statement",
      body: "Attached.",
      attachPdf: true,
    });
    expect(missing.status).toBe(400);
    expect(sent).toHaveLength(1);
  });
});

describe("client account link in document emails", () => {
  it("ends invoice and estimate emails with the client account sign-in page, in the client's language", async () => {
    const { t, sent } = await setupWithEmail();
    t.db.update(clients).set({ language: "de" }).run();
    t.db
      .insert(estimates)
      .values({ sourceId: "e1", estimateNumber: "E-7", clientSourceId: "c1", rawJson: {} })
      .run();
    for (const [entityType, entitySourceId] of [
      ["invoice", "i1"],
      ["estimate", "e1"],
    ]) {
      const res = await t.request("POST", "/api/emails/send", {
        entityType,
        entitySourceId,
        toEmail: "jane@example.com",
        attachPdf: false,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }
    for (const mail of sent) {
      expect(mail.text).toMatch(
        new RegExp(
          `\\n\\n--\\nAlle Ihre Rechnungen, Angebote und Zahlungen von ${TEST_BUSINESS.name} finden Sie in Ihrem Kundenkonto:\\nhttps://books\\.example\\.com/portal$`,
        ),
      );
      // The sign-in page, never a sign-in link: the email is kept in the sent-email log.
      expect(mail.text).not.toContain("#token=");
    }
    expect(sent).toHaveLength(2);
  });
});

describe("templates for every email type", () => {
  it("sends the old English default text in the client's language: it counts as the built-in text", async () => {
    const { t, sent } = await setupWithEmail();
    t.db.update(clients).set({ language: "fr" }).run();
    // What the settings page used to save when it was opened and saved unchanged.
    await t.request("PUT", "/api/settings/emails", {
      defaultSubject: "New invoice {{invoice_number}} from {{company_name}}",
    });
    expect((await t.request("GET", "/api/emails/templates")).json.data.invoiceSubject).toBe("");
    await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      attachPdf: false,
    });
    expect(sent[0].subject).toBe(`Facture 0042 – ${TEST_BUSINESS.name}`);
  });

  it("uses each type's reply-to, else the one in Settings → Email", async () => {
    const { t, sent } = await setupWithEmail();
    await t.request("PUT", "/api/settings/emails", {
      replyToEmail: "hello@example.com",
      templates: { invoice: { replyTo: "invoices@example.com" } },
    });
    const send = (body: Record<string, unknown>) =>
      t.request("POST", "/api/emails/send", { attachPdf: false, ...body });
    await send({ entityType: "invoice", entitySourceId: "i1" });
    await send({ entityType: "custom", toEmail: "jane@example.com", subject: "Hi", body: "Hi" });
    expect(sent[0].reply_to).toBe("invoices@example.com");
    expect(sent[1].reply_to).toBe("hello@example.com");
  });

  it("fills in the statement template's merge fields, in the client's date format", async () => {
    const { t, sent } = await setupWithEmail();
    await t.request("PUT", "/api/settings/emails", {
      templates: { statement: { subject: "Statement for {{client_name}}" } },
    });
    expect((await t.request("GET", "/api/emails/templates")).json.data).toMatchObject({
      statementSubject: "Statement for {{client_name}}",
      statementMessage: "",
    });
    const res = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "c1",
      entitySourceId: "c1",
      subject: "Statement for {{client_name}}",
      body: "Hi {{client_first_name}}, here is {{start_date}} to {{end_date}}.",
      attachPdf: false,
      periodStart: "2026-01-01",
      periodEnd: "2026-06-30",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe("Statement for Client Co");
    expect(sent[0].text).toBe("Hi Jane, here is Jan 1, 2026 to Jun 30, 2026.");
  });
});
