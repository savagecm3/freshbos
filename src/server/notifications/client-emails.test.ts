import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { deliverNotificationEmails, listNotificationEmails } from "./notification-emails";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

type Sent = { to: string[]; subject: string; text: string; replyTo?: string };

async function setup(opts: { language?: string } = {}) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const sends: Sent[] = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, subject: m.subject, text: String(m.text ?? ""), replyTo: m.replyTo });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      firstName: "Sam",
      email: "ap@example.com",
      ...(opts.language ? { language: opts.language } : {}),
    })
  ).json.data as { sourceId: string };
  const deliver = () => deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  const sentEmails = () => t.db.select().from(schema.sentEmails).all();
  const createCredit = async (body: Record<string, unknown> = {}) => {
    const res = await t.request("POST", "/api/resources/creditNotes", {
      clientSourceId: client.sourceId,
      creditNumber: "CR-7",
      amount: "25.00",
      currencyCode: "USD",
      date: "2027-02-03",
      ...body,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return String(res.json.data.sourceId);
  };
  return { t, client, sends, deliver, sentEmails, createCredit };
}

describe("credits", () => {
  it("emails the client about a new credit only when “Email the client” is ticked", async () => {
    const s = await setup();
    await s.createCredit();
    await s.deliver();
    expect(s.sends).toHaveLength(0);

    const id = await s.createCredit({ creditNumber: "CR-8", sendClientNotification: true });
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    const [mail] = s.sends;
    expect(mail.to).toEqual(["ap@example.com"]);
    expect(mail.subject).toBe(`${TEST_BUSINESS.name} has issued you a credit of $25.00`);
    expect(mail.text).toContain("Hi Sam,");
    expect(mail.text).toContain(
      `${TEST_BUSINESS.name} has issued you a credit of $25.00 on Feb 3, 2027.`,
    );
    expect(mail.text).toContain("Credit number: CR-8");
    // The client account sign-in page: a page, not a sign-in link.
    expect(mail.text).toContain("https://books.example.com/portal");
    expect(mail.text.trim().endsWith(TEST_BUSINESS.name)).toBe(true);
    expect(s.sentEmails().at(-1)).toMatchObject({ entityType: "credit_note", entitySourceId: id });
  });

  it("is in the client's language", async () => {
    const s = await setup({ language: "fr" });
    await s.createCredit({ sendClientNotification: true });
    await s.deliver();
    expect(s.sends[0].subject).toBe(`${TEST_BUSINESS.name} vous a accordé un crédit de 25,00 $US`);
    expect(s.sends[0].text).toMatch(/^Bonjour Sam,/);
    expect(s.sends[0].text).toContain("Il sera appliqué à vos prochaines factures.");
  });

  it("emails the client about a credit refund when ticked", async () => {
    const s = await setup();
    const id = await s.createCredit();
    const refund = (body: Record<string, unknown>) =>
      s.t.request("POST", `/api/resources/creditNotes/${id}/actions/refund_credit`, {
        amount: "10.00",
        date: "2027-02-10",
        method: "Check",
        ...body,
      });
    expect((await refund({})).status).toBe(200);
    expect((await refund({ amount: "5.00", sendClientNotification: true })).status).toBe(200);
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].subject).toBe(`${TEST_BUSINESS.name} has refunded $5.00`);
    expect(s.sends[0].text).toContain(
      `${TEST_BUSINESS.name} has refunded $5.00 of your credit CR-7 on Feb 10, 2027.`,
    );
  });
});

describe("online payment refunds", () => {
  async function paidOnline(s: Awaited<ReturnType<typeof setup>>) {
    const inv = createTypedResource(s.t.db, "invoices", {
      clientSourceId: s.client.sourceId,
      status: "sent",
      createDate: "2027-01-01",
      dueDate: "2099-01-31",
      lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
    }) as Record<string, unknown>;
    const invoiceSourceId = String(inv.sourceId);
    const event = {
      id: "evt_paid",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          amount_total: 10000,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceSourceId },
        },
      },
    };
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    expect(
      (
        await s.t.request("POST", "/api/webhooks/stripe", event, {
          "Stripe-Signature": `t=${ts},v1=${sig}`,
        })
      ).status,
    ).toBe(200);
    await s.deliver();
    s.sends.length = 0;
    const payment = s.t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;
    const number = s.t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, invoiceSourceId))
      .get()!.invoiceNumber;
    return { payment, number };
  }

  function stripeRefunds() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const params = new URLSearchParams(String(init?.body ?? ""));
        if (new URL(String(url)).pathname === "/v1/refunds" && init?.method === "POST")
          return Response.json({
            id: "re_1",
            object: "refund",
            amount: Number(params.get("amount")),
            currency: "usd",
            payment_intent: "pi_1",
            status: "succeeded",
            reason: null,
            created: 1_800_000_000,
          });
        return Response.json({ error: { message: "Unexpected" } }, { status: 400 });
      }),
    );
  }

  it("tells the client their payment was refunded, once", async () => {
    const s = await setup();
    const { payment, number } = await paidOnline(s);
    stripeRefunds();
    const res = await s.t.request("POST", `/api/payments/${payment.sourceId}/refund`, {
      amount: "30.00",
      requestId: "req-refund-1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    await s.deliver();
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].to).toEqual(["ap@example.com"]);
    expect(s.sends[0].subject).toBe(`${TEST_BUSINESS.name} has refunded $30.00`);
    expect(s.sends[0].text).toContain(
      `${TEST_BUSINESS.name} has refunded $30.00 of your payment for invoice ${number}`,
    );
  });

  it("sends nothing when “A refund is made” is off", async () => {
    const s = await setup();
    const { payment } = await paidOnline(s);
    writeSettingsSection(s.t.db, "notifications", { clientRefund: false });
    stripeRefunds();
    await s.t.request("POST", `/api/payments/${payment.sourceId}/refund`, {
      amount: "30.00",
      requestId: "req-refund-2",
    });
    await s.deliver();
    expect(s.sends).toHaveLength(0);
  });
});

describe("templates", () => {
  it("sends a customised template as written, with its signature and reply-to", async () => {
    const s = await setup({ language: "fr" });
    const res = await s.t.request("PUT", "/api/settings/emails", {
      emailSignature: "The Acme team",
      templates: {
        credit_issued: {
          subject: "Credit {{credit_number}} for {{client_name}}",
          body: "Hello {{client_first_name}}, you have {{credit_amount}} to spend.",
          replyTo: "accounts@example.com",
        },
      },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    await s.createCredit({ sendClientNotification: true });
    await s.deliver();
    const [mail] = s.sends;
    // Not translated, even for a French client; the amount uses the client's format.
    expect(mail.subject).toBe("Credit CR-7 for Globex");
    // (French number formatting puts a no-break space before the currency.)
    expect(mail.text.replaceAll("\u00a0", " ")).toBe(
      "Hello Sam, you have 25,00 $US to spend.\n\nThe Acme team",
    );
    expect(mail.replyTo).toBe("accounts@example.com");
  });

  it("uses the Settings → Email signature in the built-in text, and a template's own over it", async () => {
    const s = await setup();
    await s.t.request("PUT", "/api/settings/emails", {
      emailSignature: "The Acme team",
      replyToEmail: "hello@example.com",
    });
    await s.createCredit({ sendClientNotification: true });
    await s.deliver();
    expect(s.sends[0].text.trim().endsWith("The Acme team")).toBe(true);
    expect(s.sends[0].replyTo).toBe("hello@example.com");

    await s.t.request("PUT", "/api/settings/emails", {
      templates: { credit_issued: { signature: "Billing at Acme" } },
    });
    await s.createCredit({ creditNumber: "CR-9", sendClientNotification: true });
    await s.deliver();
    expect(s.sends[1].text.trim().endsWith("Billing at Acme")).toBe(true);
    expect(s.sends[1].text).not.toContain("The Acme team");
  });

  it("rejects a bad reply-to address, an unknown template and an overlong subject", async () => {
    const s = await setup();
    const put = (templates: unknown) => s.t.request("PUT", "/api/settings/emails", { templates });
    expect((await put({ refund: { replyTo: "not an address" } })).status).toBe(400);
    expect((await put({ welcome: { subject: "Hi" } })).status).toBe(400);
    expect((await put({ refund: { subject: "x".repeat(101) } })).status).toBe(400);
    expect(listNotificationEmails(s.t.db)).toHaveLength(0);
  });
});
