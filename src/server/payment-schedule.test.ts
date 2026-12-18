/**
 * Invoice gaps from #123, end to end: payment schedules (FreshBooks "Add a Payment Schedule") with the
 * portal pay flow, deposits, reminders per installment, the late fee and the lock date; turning online
 * payment off for one invoice; and a flat discount from the editor.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { addIsoDays } from "../shared/late-payments";
import { invoicePaymentChoices } from "./ops/public";
import { businessToday, loadReportBusinessInfo } from "./repositories/business-info";
import { invoiceSchedule } from "./repositories/payment-schedule";
import {
  createTypedResource,
  executeResourceAction,
  getResource,
  updateTypedResource,
} from "./repositories/resources";
import { autoBillInvoice } from "./payments/saved-cards";
import { copiedSchedule } from "../shared/payment-schedule";
import { runRemindersStep } from "./reminders/reminders";
import { getOrCreatePublicToken } from "./services/auth-store";
import { configureEmailBinding } from "./services/email-service";
import type { EmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp } from "./test-utils";
import { eq } from "drizzle-orm";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

const any = (v: unknown) => v as Record<string, any>;

function setup(opts: { stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe ? { stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" } : {},
  );
  apps.push(t);
  t.db
    .insert(schema.businesses)
    .values({
      sourceId: "b1",
      name: "Acme Inc.",
      defaultCurrencyCode: "USD",
      timezone: "UTC",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Acme Inc.",
      baseCurrency: "USD",
      rawJson: { timezone: "UTC" },
    })
    .run();
  writeSettingsSection(t.db, "business", { name: "Acme Inc.", timezone: "UTC" });
  if (opts.stripe)
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
  const sends: Array<{ to: string[]; subject: string; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const today = businessToday(loadReportBusinessInfo(t.db));
  const client = any(
    createTypedResource(t.db, "clients", {
      organization: "Globex",
      firstName: "Jane",
      email: "jane@example.com",
    }),
  );
  const schedule = {
    mode: "amount",
    installments: [
      { dueDate: today, value: "400" },
      { dueDate: addIsoDays(today, 30), value: "600" },
    ],
  };
  const invoice = (body: Record<string, unknown> = {}) =>
    any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: addIsoDays(today, -10),
        dueDate: addIsoDays(today, 30),
        lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
        paymentSchedule: schedule,
        ...body,
      }),
    );
  const row = (id: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;
  const pay = (id: string, amount: string) =>
    createTypedResource(t.db, "payments", { invoiceSourceId: id, amount, date: today });
  const step = (day: string) =>
    runRemindersStep({
      db: t.db,
      sqlite: t.sqlite,
      appUrl: "https://books.example.com",
      recordEvent: vi.fn(),
      today: day,
    });
  return { t, today, client, invoice, row, pay, step, sends, schedule };
}

describe("payment schedules", () => {
  it("saves a schedule that adds up, refuses one that doesn't, and replaces a deposit", () => {
    const s = setup();
    const inv = s.invoice({ depositPercent: 50 });
    expect(any(inv.rawJson).paymentSchedule).toEqual({
      mode: "amount",
      installments: [
        { dueDate: s.today, value: "400.00" },
        { dueDate: addIsoDays(s.today, 30), value: "600.00" },
      ],
    });
    expect(any(inv.rawJson).depositPercent).toBeUndefined();

    expect(() =>
      s.invoice({
        paymentSchedule: { mode: "percent", installments: [{ dueDate: s.today, value: "100" }] },
      }),
    ).toThrow(/2 to 12/);
    expect(() =>
      s.invoice({
        paymentSchedule: {
          mode: "amount",
          installments: [
            { dueDate: s.today, value: "400" },
            { dueDate: addIsoDays(s.today, 1), value: "500" },
          ],
        },
      }),
    ).toThrow(/not the invoice total/);

    // A line change that breaks a fixed-amount schedule must update it too; removing it works.
    expect(() =>
      updateTypedResource(s.t.db, "invoices", inv.sourceId, {
        lines: [{ name: "Consulting", qty: 2, unitCost: 1000 }],
      }),
    ).toThrow(/Update the payment schedule/);
    updateTypedResource(s.t.db, "invoices", inv.sourceId, { paymentSchedule: null });
    expect(any(s.row(inv.sourceId).rawJson).paymentSchedule).toBeUndefined();
  });

  it("offers the next installment in the portal, and counts payments toward the installments in order", async () => {
    const s = setup({ stripe: true });
    const inv = s.invoice();
    const choices = () => invoicePaymentChoices({ db: s.t.db } as never, s.row(inv.sourceId));
    expect(choices().installment).toMatchObject({ dueMinor: 40000, position: 1, count: 2 });
    expect(choices().depositMinor).toBe(0);

    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", inv.sourceId);
    const portal = async () =>
      (await s.t.request("GET", `/api/public/invoices/${token}`)).json.data;
    const first = await portal();
    expect(first.paymentOptions.installment).toEqual({
      position: 1,
      count: 2,
      dueDate: s.today,
      due: "400.00",
    });
    expect(first.paymentSchedule).toMatchObject([
      { position: 1, amount: "400.00", status: "due" },
      { position: 2, amount: "600.00", status: "due" },
    ]);

    // Checkout takes the installment (or the whole balance) but not another amount.
    const created: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const body = new URLSearchParams(String(init?.body));
        created.push(Number(body.get("line_items[0][price_data][unit_amount]")));
        const id = `cs_${created.length}`;
        if (String(url).includes("/expire")) return Response.json({ id, status: "expired" });
        return Response.json({ id, url: `https://checkout.stripe.com/c/${id}`, status: "open" });
      }),
    );
    const checkout = (amount: string) =>
      s.t.request("POST", `/api/public/invoices/${token}/checkout`, { amount });
    expect((await checkout("123.00")).status).toBe(400);
    expect((await checkout("400.00")).status).toBe(200);
    expect(created[0]).toBe(40000);

    s.pay(inv.sourceId, "500.00");
    const after = await portal();
    expect(after.paymentSchedule).toMatchObject([
      { position: 1, paid: "400.00", status: "paid" },
      { position: 2, paid: "100.00", due: "500.00", status: "partial" },
    ]);
    expect(after.paymentOptions.installment).toMatchObject({ position: 2, due: "500.00" });
  });

  it("sends a reminder for each installment instead of the due date, with the installment's amount", async () => {
    const s = setup();
    const inv = s.invoice({
      lateReminders: [{ enabled: true, delay: 0, when: "after" }],
    });
    await s.step(s.today);
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].text).toContain("$400.00");
    expect(s.sends[0].text).toContain("installment 1 of 2");

    // Paid off: the next reminder is for installment 2, on its own date.
    s.pay(inv.sourceId, "400.00");
    await s.step(addIsoDays(s.today, 10));
    expect(s.sends).toHaveLength(1);
    await s.step(addIsoDays(s.today, 30));
    expect(s.sends).toHaveLength(2);
    expect(s.sends[1].text).toContain("$600.00");
    expect(s.sends[1].text).toContain("installment 2 of 2");
    const runs = s.t.db.select().from(schema.invoiceAutomationRuns).all();
    expect(runs.map((r) => [r.kind, r.dueDate, r.status])).toEqual([
      ["reminder", s.today, "sent"],
      ["reminder", addIsoDays(s.today, 30), "sent"],
    ]);
  });

  it("adds the late fee to the installment that was late, and skips it in a locked period", async () => {
    const s = setup();
    const fee = { enabled: true, type: "flat", value: "25", days: 2 };
    const inv = s.invoice({ lateFee: fee });
    // Two days after installment 1 (not the invoice's due date, a month away).
    await s.step(addIsoDays(s.today, 2));
    const raw = any(s.row(inv.sourceId).rawJson);
    expect(raw.late_fee_applied).toMatchObject({ amount: "25.00", installment: 1 });
    const sched = invoiceSchedule(s.t.db, s.row(inv.sourceId), addIsoDays(s.today, 2))!;
    expect(sched.installments.map((i) => i.amountMinor)).toEqual([42500, 60000]);

    const locked = s.invoice({ lateFee: fee });
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: s.today });
    await s.step(addIsoDays(s.today, 3));
    expect(any(getResource(s.t.db, "invoices", locked.sourceId)).lines).toHaveLength(1);
    const runs = s.t.db
      .select()
      .from(schema.invoiceAutomationRuns)
      .where(eq(schema.invoiceAutomationRuns.invoiceSourceId, locked.sourceId))
      .all();
    expect(runs).toMatchObject([{ kind: "late_fee", status: "skipped", detail: "books locked" }]);
  });
});

describe("duplicating an invoice with a payment schedule", () => {
  it("copies the schedule, moving its dates as far as the issue date moved", async () => {
    const s = setup();
    const inv = s.invoice({
      paymentSchedule: {
        mode: "percent",
        installments: [
          { dueDate: s.today, value: "30" },
          { dueDate: addIsoDays(s.today, 30), value: "70" },
        ],
      },
    });
    // The original was issued 10 days ago; the copy is issued today.
    const res = any(await executeResourceAction(s.t.db, "invoices", inv.sourceId, "duplicate"));
    expect(res.ok).toBe(true);
    expect(any(s.row(res.sourceId).rawJson).paymentSchedule).toEqual({
      mode: "percent",
      installments: [
        { dueDate: addIsoDays(s.today, 10), value: "30" },
        { dueDate: addIsoDays(s.today, 40), value: "70" },
      ],
    });
    // The app's own duplicate (the invoice page) sends the same schedule.
    expect(copiedSchedule(s.row(inv.sourceId).rawJson, inv.createDate, s.today)).toEqual(
      any(s.row(res.sourceId).rawJson).paymentSchedule,
    );
  });

  it("turns fixed amounts into the same split in percents once a late fee changed the total", () => {
    expect(
      copiedSchedule(
        {
          late_fee_applied: { amount: "25.00" },
          paymentSchedule: {
            mode: "amount",
            installments: [
              { dueDate: "2027-01-01", value: "400" },
              { dueDate: "2027-02-01", value: "600" },
            ],
          },
        },
        "2026-12-01",
        "2026-12-02",
      ),
    ).toEqual({
      mode: "percent",
      installments: [
        { dueDate: "2027-01-02", value: "40" },
        { dueDate: "2027-02-02", value: "60" },
      ],
    });
  });
});

describe("online payment per invoice", () => {
  it("stops AutoPay from charging a saved card for an invoice with online payments off", async () => {
    const s = setup();
    const off = s.invoice({ paymentSchedule: null, onlinePaymentsEnabled: false });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(
      await autoBillInvoice(s.t.db, { secretKey: "sk_test_x" } as never, off.sourceId),
    ).toEqual({ status: "skipped", reason: "online-off" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("turns off the portal's Pay button and Checkout for one invoice", async () => {
    const s = setup({ stripe: true });
    const on = s.invoice({ paymentSchedule: null });
    const off = s.invoice({ paymentSchedule: null, onlinePaymentsEnabled: false });
    const portal = async (id: string) => {
      const token = getOrCreatePublicToken(s.t.sqlite, "invoice", id);
      return {
        token,
        data: (await s.t.request("GET", `/api/public/invoices/${token}`)).json.data,
      };
    };
    expect((await portal(on.sourceId)).data.checkoutEnabled).toBe(true);
    const offPortal = await portal(off.sourceId);
    expect(offPortal.data.checkoutEnabled).toBe(false);
    const res = await s.t.request("POST", `/api/public/invoices/${offPortal.token}/checkout`, {});
    expect(res.status).toBe(409);

    // Turned back on from the invoice's settings.
    updateTypedResource(s.t.db, "invoices", off.sourceId, { onlinePaymentsEnabled: true });
    expect((await portal(off.sourceId)).data.checkoutEnabled).toBe(true);
  });
});

describe("flat discount from the editor", () => {
  it("saves a flat amount and keeps it when the lines change", () => {
    const s = setup();
    const inv = s.invoice({
      paymentSchedule: null,
      discountPercent: 0,
      discountTotal: 50,
      lines: [{ name: "Consulting", qty: 1, unitCost: 1000, taxName1: "Tax", taxPercent1: 10 }],
    });
    // 1000 − 50 = 950, plus 10% tax on the discounted amount.
    expect(s.row(inv.sourceId).amount).toBe("1045.00");
    expect(s.row(inv.sourceId).discountTotal).toBe("-50.00");
    updateTypedResource(s.t.db, "invoices", inv.sourceId, {
      lines: [{ name: "Consulting", qty: 2, unitCost: 1000 }],
    });
    expect(s.row(inv.sourceId).amount).toBe("1950.00");
  });
});
