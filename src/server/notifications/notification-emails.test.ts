import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { runProfile } from "../recurring/recurring";
import { runRetainer } from "../recurring/retainers";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  deliverNotificationEmails,
  listNotificationEmails,
  MAX_ATTEMPTS,
  notificationsPendingAt,
} from "./notification-emails";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

type Sent = { to: string[]; subject: string; text: string };

async function setup(opts: { email?: boolean; failSends?: number } = {}) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const sends: Sent[] = [];
  let failuresLeft = opts.failSends ?? 0;
  if (opts.email !== false) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error("mail server unavailable");
        }
        sends.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      firstName: "Sam",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const sentInvoice = (amount: number) => {
    const inv = createTypedResource(t.db, "invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2027-01-01",
      dueDate: "2027-01-31",
      lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
    }) as Record<string, unknown>;
    return String(inv.sourceId);
  };
  const invoiceNumber = (id: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!
      .invoiceNumber;
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const paidOnline = (invoiceId: string, cents: number, id = "cs_1") => ({
    id: `evt_${id}`,
    type: "checkout.session.completed",
    data: {
      object: {
        id,
        payment_status: "paid",
        amount_total: cents,
        currency: "usd",
        payment_intent: `pi_${id}`,
        metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceId },
      },
    },
  });
  const deliver = (now?: Date) =>
    deliverNotificationEmails({ db: t.db, sqlite: t.sqlite }, { now });
  const notify = (body: Record<string, unknown>) =>
    writeSettingsSection(t.db, "notifications", body);
  const sentEmails = () => t.db.select().from(schema.sentEmails).all();
  return {
    t,
    client,
    sentInvoice,
    invoiceNumber,
    webhook,
    paidOnline,
    deliver,
    notify,
    sends,
    sentEmails,
  };
}

const to = (s: Sent) => s.to.join(",");

describe("online payments", () => {
  it("emails the owner and a receipt to the client, once, however often Stripe retries", async () => {
    const s = await setup();
    const inv = s.sentInvoice(100);
    const number = s.invoiceNumber(inv);

    expect((await s.webhook(s.paidOnline(inv, 4000))).status).toBe(200);
    // Stripe retries the same event: the payment and its emails are recorded once.
    expect((await s.webhook(s.paidOnline(inv, 4000))).json).toMatchObject({ duplicate: true });
    // Nothing goes out during the webhook itself: the alarm sends it.
    expect(s.sends).toHaveLength(0);
    expect(notificationsPendingAt(s.t.db)).not.toBeNull();

    await s.deliver();
    await s.deliver(); // a retried alarm sends nothing new
    expect(s.sends).toHaveLength(2);
    const owner = s.sends.find((m) => to(m) === TEST_OWNER.email)!;
    expect(owner.subject).toBe(`Globex has paid invoice ${number}`);
    expect(owner.text).toContain("Globex paid $40.00 online");
    expect(owner.text).toContain("Amount outstanding: $60.00");
    expect(owner.text).toContain(`https://books.example.com/invoices/${inv}`);

    const receipt = s.sends.find((m) => to(m) === "ap@example.com")!;
    expect(receipt.subject).toBe(
      `${TEST_BUSINESS.name} has received your payment for invoice ${number}`,
    );
    expect(receipt.text).toContain("Hi Sam,");
    expect(receipt.text).toContain("Thank you for your payment of $40.00");
    expect(receipt.text).toContain("Amount outstanding: $60.00");
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", inv);
    expect(receipt.text).toContain(`https://books.example.com/view/invoice/${token}`);
    // The share link opens the invoice without signing in: neither the outbox nor Sent Emails keeps it.
    for (const stored of [
      ...listNotificationEmails(s.t.db).map((m) => m.body),
      ...s.sentEmails().map((e) => e.body ?? ""),
    ])
      expect(stored).not.toContain(token);
    expect(s.sentEmails().find((e) => e.toEmail === "ap@example.com")!.body).toContain(
      "[link to view online, not stored]",
    );

    // Both are in Sent Emails; the receipt is filed under the invoice.
    expect(s.sentEmails()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toEmail: TEST_OWNER.email, entityType: "notification" }),
        expect.objectContaining({
          toEmail: "ap@example.com",
          entityType: "invoice",
          entitySourceId: inv,
        }),
      ]),
    );
    expect(notificationsPendingAt(s.t.db)).toBeNull();
  });

  it("says the invoice is paid in full when nothing is left", async () => {
    const s = await setup();
    const inv = s.sentInvoice(40);
    await s.webhook(s.paidOnline(inv, 4000));
    await s.deliver();
    expect(s.sends.every((m) => m.text.includes("The invoice is now paid in full."))).toBe(true);
  });

  it("sends nothing when the settings are off", async () => {
    const s = await setup();
    s.notify({ invoicePaid: false, clientPaymentReceipt: false });
    await s.webhook(s.paidOnline(s.sentInvoice(100), 4000));
    await s.deliver();
    expect(s.sends).toHaveLength(0);
  });

  it("the master switch turns off owner emails but not client receipts", async () => {
    const s = await setup();
    s.notify({ enabled: false });
    await s.webhook(s.paidOnline(s.sentInvoice(100), 4000));
    await s.deliver();
    expect(s.sends.map(to)).toEqual(["ap@example.com"]);
  });

  it("queues nothing when email isn't set up", async () => {
    const s = await setup({ email: false });
    const inv = s.sentInvoice(100);
    expect((await s.webhook(s.paidOnline(inv, 4000))).status).toBe(200);
    expect(listNotificationEmails(s.t.db)).toHaveLength(0);
    expect(await s.deliver()).toBeNull();
  });

  it("a broken outbox never fails the payment", async () => {
    const s = await setup();
    s.t.sqlite.exec("DROP TABLE notification_emails");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const inv = s.sentInvoice(100);
    expect((await s.webhook(s.paidOnline(inv, 4000))).status).toBe(200);
    expect(
      s.t.db
        .select()
        .from(schema.payments)
        .all()
        .filter((p) => p.invoiceSourceId === inv),
    ).toHaveLength(1);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("delivery", () => {
  it("retries a failed delivery, then gives up after a few attempts", async () => {
    const s = await setup({ failSends: 100 });
    s.notify({ clientPaymentReceipt: false });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await s.webhook(s.paidOnline(s.sentInvoice(100), 4000));
    let now = new Date();
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await s.deliver(now);
      now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    }
    const [row] = listNotificationEmails(s.t.db);
    expect(row).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(await s.deliver(now)).toBeNull();
    // Each attempt is in Sent Emails as failed.
    expect(s.sentEmails().filter((e) => e.status === "failed")).toHaveLength(MAX_ATTEMPTS);
    spy.mockRestore();
  });

  it("sends after a failed first attempt", async () => {
    const s = await setup({ failSends: 1 });
    s.notify({ clientPaymentReceipt: false });
    await s.webhook(s.paidOnline(s.sentInvoice(100), 4000));
    const next = await s.deliver();
    expect(s.sends).toHaveLength(0);
    expect(next).toBeGreaterThan(Date.now());
    await s.deliver(new Date(next! + 1000));
    expect(s.sends).toHaveLength(1);
    expect(listNotificationEmails(s.t.db)[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("never resends a message that was cut off mid-send", async () => {
    const s = await setup();
    s.notify({ clientPaymentReceipt: false });
    await s.webhook(s.paidOnline(s.sentInvoice(100), 4000));
    s.t.sqlite.exec(
      "UPDATE notification_emails SET status = 'sending', attempts = 1, updated_at = '2020-01-01T00:00:00.000Z'",
    );
    await s.deliver();
    expect(s.sends).toHaveLength(0);
    expect(listNotificationEmails(s.t.db)[0].status).toBe("failed");
  });
});

describe("recorded payments", () => {
  it("emails the client only when “Send client a payment notification email” is ticked", async () => {
    const s = await setup();
    const inv = s.sentInvoice(100);
    const pay = (body: Record<string, unknown>) =>
      s.t.request("POST", "/api/resources/payments", {
        invoiceSourceId: inv,
        amount: "25.00",
        date: "2027-01-05",
        type: "Check",
        ...body,
      });
    expect((await pay({})).status).toBe(201);
    await s.deliver();
    expect(s.sends).toHaveLength(0);

    expect((await pay({ sendClientNotification: true })).status).toBe(201);
    await s.deliver();
    // The owner recorded it, so only the client is emailed.
    expect(s.sends.map(to)).toEqual(["ap@example.com"]);
    expect(s.sends[0].subject).toBe(
      `${TEST_BUSINESS.name} has received your payment for invoice ${s.invoiceNumber(inv)}`,
    );
    expect(s.sends[0].text).toContain("$25.00");
    // The payment date in the client's date format.
    expect(s.sends[0].text).toContain("on Jan 5, 2027");
    expect(s.sends[0].text).toContain("Amount outstanding: $50.00");
  });
});

describe("estimates", () => {
  it("emails the owner when a client accepts an estimate", async () => {
    const s = await setup();
    const est = createTypedResource(s.t.db, "estimates", {
      clientSourceId: s.client.sourceId,
      status: "sent",
      createDate: "2027-01-01",
      lines: [{ name: "Website", qty: 1, unitCost: 500 }],
    }) as Record<string, any>;
    s.t.db
      .update(schema.estimates)
      .set({ status: "sent" })
      .where(eq(schema.estimates.sourceId, est.sourceId))
      .run();
    const token = getOrCreatePublicToken(s.t.sqlite, "estimate", est.sourceId);
    const res = await s.t.request("POST", `/api/public/estimates/${token}/accept`, {
      signerName: "Pat Client",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(to(s.sends[0])).toBe(TEST_OWNER.email);
    expect(s.sends[0].subject).toBe(`Globex has accepted Estimate ${est.estimateNumber}`);
    expect(s.sends[0].text).toContain("Signed by: Pat Client");
    expect(s.sends[0].text).toContain(
      `View the estimate or convert it to an invoice: https://books.example.com/estimates/${est.sourceId}`,
    );
  });

  it("sends nothing when estimate notifications are off", async () => {
    const s = await setup();
    s.notify({ estimateAccepted: false });
    const est = createTypedResource(s.t.db, "estimates", {
      clientSourceId: s.client.sourceId,
      status: "sent",
      lines: [{ name: "Website", qty: 1, unitCost: 500 }],
    }) as Record<string, any>;
    s.t.db
      .update(schema.estimates)
      .set({ status: "sent" })
      .where(eq(schema.estimates.sourceId, est.sourceId))
      .run();
    const token = getOrCreatePublicToken(s.t.sqlite, "estimate", est.sourceId);
    await s.t.request("POST", `/api/public/estimates/${token}/accept`, { signerName: "Pat" });
    await s.deliver();
    expect(s.sends).toHaveLength(0);
  });
});

describe("invoice viewed", () => {
  it("is off by default; when on, emails the owner on the first view only", async () => {
    const s = await setup();
    const view = (id: string) =>
      s.t.request(
        "POST",
        `/api/public/invoices/${getOrCreatePublicToken(s.t.sqlite, "invoice", id)}/viewed`,
        {},
      );
    expect((await view(s.sentInvoice(100))).status).toBe(200);
    await s.deliver();
    expect(s.sends).toHaveLength(0);

    s.notify({ invoiceViewed: true });
    const inv = s.sentInvoice(100);
    await view(inv);
    await view(inv);
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].subject).toBe(`Globex viewed invoice ${s.invoiceNumber(inv)}`);
  });
});

describe("recurring invoices", () => {
  const template = (s: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>) =>
    createTypedResource(s.t.db, "recurringProfiles", {
      clientSourceId: s.client.sourceId,
      frequency: "m",
      nextDate: "2027-01-01",
      lines: [{ name: "Retainer", qty: 1, unitCost: 1500 }],
      ...body,
    }) as Record<string, any>;
  const run = (s: Awaited<ReturnType<typeof setup>>, id: string) =>
    runProfile(
      { db: s.t.db, sqlite: s.t.sqlite },
      s.t.db
        .select()
        .from(schema.recurringProfiles)
        .where(eq(schema.recurringProfiles.sourceId, id))
        .get()!,
      { today: "2027-01-01", recordEvent: s.t.services.recordEvent },
    );

  it("tells the owner a recurring invoice was sent", async () => {
    const s = await setup();
    const tpl = template(s, { sendEmail: true });
    const [result] = await run(s, tpl.sourceId);
    expect(result.sent).toBe(true);
    s.sends.length = 0; // the invoice email itself
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(to(s.sends[0])).toBe(TEST_OWNER.email);
    expect(s.sends[0].subject).toBe(
      `Recurring Invoice (${s.invoiceNumber(result.invoiceSourceId!)}) was sent to Globex`,
    );
  });

  it("tells the owner when the recurring invoice couldn't be delivered", async () => {
    const s = await setup();
    s.t.db
      .update(schema.clients)
      .set({ email: "" })
      .where(eq(schema.clients.sourceId, s.client.sourceId))
      .run();
    const tpl = template(s, { sendEmail: true });
    const [result] = await run(s, tpl.sourceId);
    expect(result.sent).toBe(false);
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].subject).toBe(
      `Invoice ${s.invoiceNumber(result.invoiceSourceId!)} delivery was unsuccessful`,
    );
  });

  it("sends nothing when those settings are off", async () => {
    const s = await setup();
    s.notify({ recurringInvoiceSent: false });
    await run(s, template(s, { sendEmail: true }).sourceId);
    s.sends.length = 0;
    await s.deliver();
    expect(s.sends).toHaveLength(0);
  });
});

describe("retainer invoices", () => {
  const runRetainerFor = async (s: Awaited<ReturnType<typeof setup>>) => {
    const r = createTypedResource(s.t.db, "retainers", {
      clientSourceId: s.client.sourceId,
      title: "Monthly support",
      startDate: "2027-01-01",
      frequency: "Monthly",
      amount: 1500,
      sendEmail: true,
    }) as Record<string, any>;
    const row = s.t.db
      .select()
      .from(schema.retainers)
      .where(eq(schema.retainers.sourceId, r.sourceId))
      .get()!;
    const [result] = await runRetainer({ db: s.t.db, sqlite: s.t.sqlite }, row, {
      today: "2027-01-01",
      recordEvent: s.t.services.recordEvent,
    });
    return result;
  };

  it("names the retainer, not a recurring template, when its invoice is sent", async () => {
    const s = await setup();
    const result = await runRetainerFor(s);
    expect(result.sent).toBe(true);
    s.sends.length = 0; // the invoice email itself
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    const number = s.invoiceNumber(result.invoiceSourceId!);
    expect(s.sends[0].subject).toBe(`Retainer Invoice (${number}) was sent to Globex`);
    expect(s.sends[0].text).toContain('for the retainer "Monthly support"');
    expect(s.sends[0].text).not.toContain("recurring template");
    // The in-app notification says the same.
    const notes = (await s.t.request("GET", "/api/notifications")).json.data as Array<{
      type: string;
      title: string;
      message: string;
    }>;
    expect(notes.find((n) => n.type === "recurring.invoice_sent")).toMatchObject({
      title: `Retainer invoice ${number} sent`,
      message: 'Created for the retainer "Monthly support" and emailed to the client.',
    });
  });

  it("names the retainer when its invoice couldn't be delivered", async () => {
    const s = await setup();
    s.t.db
      .update(schema.clients)
      .set({ email: "" })
      .where(eq(schema.clients.sourceId, s.client.sourceId))
      .run();
    const result = await runRetainerFor(s);
    expect(result.sent).toBe(false);
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].text).toContain('for the retainer "Monthly support"');
    expect(s.sends[0].text).not.toContain("recurring template");
  });
});

describe("failed automatic payments", () => {
  it("emails the client when a charge fails and will be retried, then the owner and client when the retry is declined", async () => {
    const s = await setup();
    const inv = s.sentInvoice(100);
    s.t.db
      .update(schema.invoices)
      .set({ rawJson: { autobill: { status: "pending", card: "Visa ending 4242" } } })
      .where(eq(schema.invoices.sourceId, inv))
      .run();
    const failed = (pi: string, attempt: number) => ({
      id: `evt_${pi}`,
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: pi,
          last_payment_error: { message: "Your card was declined." },
          metadata: {
            freshbos_kind: "autobill",
            invoice_source_id: inv,
            autobill_attempt: String(attempt),
          },
        },
      },
    });
    // Stripe retries webhooks: the same failure emails once.
    expect((await s.webhook(failed("pi_x", 1))).status).toBe(200);
    expect((await s.webhook(failed("pi_x", 1))).status).toBe(200);
    await s.deliver();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].subject).toBe("Failed Payment to Acme Inc.");
    expect(s.sends[0].text).toContain("Your card was declined.");
    expect(s.sends[0].text).toContain("We'll try Visa ending 4242 again on ");
    expect(s.sends[0].text).toContain("Reason: Your card was declined.");

    // The retry (attempt 2) fails too: declined, the owner and the client hear about it.
    s.t.db
      .update(schema.invoices)
      .set({
        rawJson: { autobill: { status: "pending", card: "Visa ending 4242", attempt: 2 } },
      })
      .where(eq(schema.invoices.sourceId, inv))
      .run();
    expect((await s.webhook(failed("pi_y", 2))).status).toBe(200);
    await s.deliver();
    expect(s.sends).toHaveLength(3);
    const subjects = s.sends.slice(1).map((m) => m.subject);
    expect(subjects).toContain(
      `Globex has had an unsuccessful payment on invoice ${s.invoiceNumber(inv)}`,
    );
    expect(subjects).toContain("Failed Payment to Acme Inc.");
    const owner = s.sends.slice(1).find((m) => m.subject.startsWith("Globex"))!;
    expect(owner.text).toContain("Retry payment");
  });

  it("doesn't email the client about failed charges when that's turned off", async () => {
    const s = await setup();
    s.notify({ clientPaymentFailed: false });
    const inv = s.sentInvoice(100);
    s.t.db
      .update(schema.invoices)
      .set({ rawJson: { autobill: { status: "pending", card: "Visa ending 4242" } } })
      .where(eq(schema.invoices.sourceId, inv))
      .run();
    const res = await s.webhook({
      id: "evt_pi_z",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: "pi_z",
          last_payment_error: { message: "Your card was declined." },
          metadata: { freshbos_kind: "autobill", invoice_source_id: inv },
        },
      },
    });
    expect(res.status).toBe(200);
    await s.deliver();
    expect(s.sends).toHaveLength(0);
  });
});
