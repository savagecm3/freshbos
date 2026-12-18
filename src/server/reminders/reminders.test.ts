import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import {
  addIsoDays,
  isLateFeeLine,
  lateFeeMinor,
  normalizeLateFee,
  normalizeReminders,
  normalizeRemindersSettings,
  reminderDate,
} from "../../shared/late-payments";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { runReport } from "../repositories/reports";
import { createTypedResource, getResource, updateTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { resetRateLimit } from "../services/auth-store";
import { computeDocumentTotals } from "../../client/pages/documents/totals";
import { mapRawLinesToPaperLines } from "../../client/pages/forms";
import { invoicePaymentChoices } from "../ops/public";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  GRACE_DAYS,
  dueStatus,
  fillReminderTemplate,
  remindersPendingAt,
  runInvoiceSteps,
  runRemindersStep,
} from "./reminders";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

const any = (v: unknown) => v as Record<string, any>;

const ON = (delay: number, when: "before" | "after" = "after") => ({ enabled: true, delay, when });

function setup(opts: { email?: boolean; appUrl?: string | null } = {}) {
  const t = createTestApp(opts.appUrl === null ? { appUrl: null } : {});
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
  const sends: Array<{ to: string[]; subject: string; text: string; attachments: number }> = [];
  if (opts.email !== false) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sends.push({
          to: m.to,
          subject: m.subject,
          text: String(m.text ?? ""),
          attachments: Array.isArray(m.attachments) ? m.attachments.length : 0,
        });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }
  const today = businessToday(loadReportBusinessInfo(t.db));
  const client = any(
    createTypedResource(t.db, "clients", {
      organization: "Globex",
      firstName: "Jane",
      email: "jane@example.com",
    }),
  );
  const invoice = (body: Record<string, unknown> = {}) =>
    any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: addIsoDays(today, -40),
        dueDate: today,
        lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
        ...body,
      }),
    );
  const deps = { db: t.db, sqlite: t.sqlite, appUrl: "https://books.example.com" as string | null };
  const recordEvent = vi.fn();
  const step = (day: string) => runRemindersStep({ ...deps, recordEvent, today: day });
  const runs = () => t.db.select().from(schema.invoiceAutomationRuns).all();
  const inv = (id: string) => any(getResource(t.db, "invoices", id));
  return { t, deps, client, invoice, today, sends, step, runs, inv, recordEvent };
}

describe("settings shapes (FreshBooks API)", () => {
  it("reads FreshBooks late_reminders (delay or days, negative = before)", () => {
    const r = normalizeReminders([
      { enabled: true, delay: 3, position: 1, body: "Kindly pay" },
      { enabled: false, days: 15, position: 2 },
      { enabled: true, delay: -2, position: 3 },
      { enabled: true, delay: 9 },
    ])!;
    expect(r).toHaveLength(3);
    expect(r[0]).toEqual({
      position: 1,
      enabled: true,
      delay: 3,
      when: "after",
      body: "Kindly pay",
    });
    expect(r[1]).toMatchObject({ enabled: false, delay: 15, when: "after" });
    expect(r[2]).toMatchObject({ delay: 2, when: "before" });
    expect(normalizeReminders([])).toBeNull();
    expect(normalizeReminders("[]")).toBeNull();
    expect(normalizeReminders('[{"enabled":true,"delay":1}]')).toHaveLength(1);
  });

  it("reads FreshBooks late_fee", () => {
    expect(
      normalizeLateFee({
        enabled: true,
        type: "percent",
        calculation_type: "total",
        value: 10,
        days: 30,
        repeat: false,
        first_tax_name: "GST",
        first_tax_percent: 5,
      }),
    ).toMatchObject({
      enabled: true,
      type: "percent",
      calculation_type: "total",
      value: "10",
      days: 30,
      first_tax_name: "GST",
      first_tax_percent: "5",
    });
    expect(normalizeLateFee(null)).toBeNull();
    expect(normalizeLateFee({ type: "flat", value: "-5" })).toMatchObject({
      type: "flat",
      value: "0",
    });
  });

  it("fills settings defaults and keeps three reminder slots", () => {
    const s = normalizeRemindersSettings({ reminders: [ON(2)] });
    expect(s.reminders).toHaveLength(3);
    expect(s.reminders[0]).toMatchObject({ enabled: true, delay: 2 });
    expect(s.reminders[1].enabled).toBe(false);
    expect(s.subject).toContain("{{invoice_number}}");
    expect(s.lateFee.enabled).toBe(false);
  });
});

describe("schedule", () => {
  it("dates reminders before or after the due date", () => {
    expect(reminderDate("2027-03-10", { delay: 3, when: "before" })).toBe("2027-03-07");
    expect(reminderDate("2027-03-10", { delay: 0, when: "after" })).toBe("2027-03-10");
    expect(reminderDate("2027-02-25", { delay: 7, when: "after" })).toBe("2027-03-04");
  });

  it("words the due date the way FreshBooks' reminder does", () => {
    expect(dueStatus("2027-03-10", "2027-03-07")).toBe("is due in 3 days");
    expect(dueStatus("2027-03-10", "2027-03-10")).toBe("is due today");
    expect(dueStatus("2027-03-10", "2027-03-11")).toBe("is 1 day overdue");
    expect(dueStatus("2027-03-10", "2027-03-15")).toBe("is 5 days overdue");
  });

  it("fills our and FreshBooks' merge fields, and drops a line whose value is empty", () => {
    const out = fillReminderTemplate(
      "Hi {{client_first_name}},\n\n::Invoice Number:: for ::Amount Outstanding::\n\n{{reminder_message}}\n\nPay: {{invoice_link}}",
      {
        client_first_name: "Jane",
        invoice_number: "0000042",
        amount_due: "$10.00",
        reminder_message: "",
        invoice_link: "",
      },
    );
    expect(out).toBe("Hi Jane,\n\n0000042 for $10.00");
  });
});

describe("where an invoice's settings come from", () => {
  it("copies Settings → Reminders onto new invoices only", () => {
    const s = setup();
    const before = s.invoice();
    writeSettingsSection(
      s.t.db,
      "reminders",
      normalizeRemindersSettings({
        reminders: [ON(1)],
        lateFee: { enabled: true, type: "flat", value: "25", days: 10 },
      }),
    );
    const after = s.invoice();
    expect(normalizeReminders(after.lateRemindersJson)?.[0]).toMatchObject({
      enabled: true,
      delay: 1,
    });
    expect(normalizeLateFee(after.lateFeeJson)).toMatchObject({ enabled: true, value: "25" });
    // The invoice made before the change keeps what it had (reminders off).
    expect(normalizeReminders(before.lateRemindersJson)?.some((r) => r.enabled)).toBe(false);
    expect(normalizeLateFee(before.lateFeeJson)?.enabled).toBe(false);
  });

  it("uses the client's own settings, and a client's reminders cover their unpaid invoices", () => {
    const s = setup();
    const existing = s.invoice();
    const paid = s.invoice();
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: paid.sourceId,
      amount: "1000.00",
      date: s.today,
    });
    updateTypedResource(s.t.db, "clients", s.client.sourceId, {
      lateReminders: [ON(3, "before"), ON(5)],
      lateFee: { enabled: true, type: "percent", value: "2", days: 15 },
    });
    expect(normalizeReminders(s.inv(existing.sourceId).lateRemindersJson)?.[0]).toMatchObject({
      enabled: true,
      when: "before",
    });
    // Paid invoices are left alone; the late fee only applies to new invoices.
    expect(normalizeReminders(s.inv(paid.sourceId).lateRemindersJson)?.[0].enabled).toBe(false);
    expect(normalizeLateFee(s.inv(existing.sourceId).lateFeeJson)?.enabled).toBe(false);
    const fresh = s.invoice();
    expect(normalizeReminders(fresh.lateRemindersJson)).toHaveLength(2);
    expect(normalizeLateFee(fresh.lateFeeJson)).toMatchObject({ enabled: true, value: "2" });
  });

  it("saves a late fee edited on an invoice as the client's for future invoices", () => {
    const s = setup();
    const a = s.invoice();
    updateTypedResource(s.t.db, "invoices", a.sourceId, {
      lateFee: { enabled: true, type: "flat", value: "15", days: 5 },
    });
    expect(normalizeLateFee(s.inv(a.sourceId).lateFeeJson)).toMatchObject({ value: "15" });
    expect(normalizeLateFee(s.invoice().lateFeeJson)).toMatchObject({ enabled: true, value: "15" });
  });
});

describe("sending reminders", () => {
  it("sends each reminder once, on its day, never twice across alarm runs", async () => {
    const s = setup();
    const due = addIsoDays(s.today, 5);
    const i = s.invoice({ dueDate: due, lateReminders: [ON(2, "before"), ON(1), ON(7)] });

    await s.step(addIsoDays(due, -3));
    expect(s.sends).toHaveLength(0);

    await s.step(addIsoDays(due, -2));
    await s.step(addIsoDays(due, -2)); // a retried alarm
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].to).toEqual(["jane@example.com"]);
    expect(s.sends[0].subject).toBe(
      `Reminder: Invoice ${i.invoiceNumber} from Acme Inc. is unpaid`,
    );
    expect(s.sends[0].text).toContain("is due in 2 days");
    expect(s.sends[0].text).toContain("https://books.example.com/view/invoice/");
    expect(s.sends[0].attachments).toBe(0);

    await s.step(addIsoDays(due, 1));
    await s.step(addIsoDays(due, 3));
    expect(s.sends).toHaveLength(2);
    expect(s.sends[1].subject).toContain("is overdue");
    expect(s.sends[1].text).toContain("is 1 day overdue");

    await s.step(addIsoDays(due, 7));
    await s.step(addIsoDays(due, 8));
    expect(s.sends).toHaveLength(3);
    expect(s.runs().map((r) => r.status)).toEqual(["sent", "sent", "sent"]);

    // Recorded as reminders in the invoice's sent emails.
    const emails = s.t.db.select().from(schema.sentEmails).all();
    expect(emails.every((e) => any(e.rawJson).type === "reminder")).toBe(true);
    expect(emails.every((e) => e.entitySourceId === i.sourceId)).toBe(true);
  });

  it("sends only the latest reminder when several are due at once", async () => {
    const s = setup();
    const due = addIsoDays(s.today, -5);
    s.invoice({ dueDate: due, lateReminders: [ON(1), ON(3), ON(5)] });
    await s.step(s.today);
    expect(s.sends).toHaveLength(1);
    expect(s.runs().map((r) => [r.step, r.status])).toEqual([
      [1, "skipped"],
      [2, "skipped"],
      [3, "sent"],
    ]);
  });

  it(`skips reminders more than ${GRACE_DAYS} days late instead of sending them`, async () => {
    const s = setup();
    s.invoice({ dueDate: addIsoDays(s.today, -30), lateReminders: [ON(1), ON(14)] });
    await s.step(s.today);
    expect(s.sends).toHaveLength(0);
    expect(s.runs().every((r) => r.status === "skipped")).toBe(true);
  });

  it("sends nothing for drafts, paid, archived or reminder-less invoices", async () => {
    const s = setup();
    const rem = { lateReminders: [ON(0)] };
    s.invoice({ ...rem, status: "draft" });
    const paid = s.invoice(rem);
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: paid.sourceId,
      amount: "1000.00",
      date: s.today,
    });
    const archived = s.invoice(rem);
    updateTypedResource(s.t.db, "invoices", archived.sourceId, { visibilityState: 2 });
    s.invoice(); // the defaults: reminders off
    await s.step(s.today);
    expect(s.sends).toHaveLength(0);
    expect(s.runs()).toHaveLength(0);
    expect(remindersPendingAt(s.t.db, s.t.sqlite)).toBeNull();
  });

  it("reminds a partly paid invoice for what's left", async () => {
    const s = setup();
    const i = s.invoice({ lateReminders: [ON(0)] });
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: i.sourceId,
      amount: "400.00",
      date: s.today,
    });
    await s.step(s.today);
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].text).toContain("$600.00");
  });

  it("starts a new schedule when the due date moves", async () => {
    const s = setup();
    const i = s.invoice({ lateReminders: [ON(0)] });
    await s.step(s.today);
    const later = addIsoDays(s.today, 10);
    updateTypedResource(s.t.db, "invoices", i.sourceId, { dueDate: later });
    await s.step(s.today);
    expect(s.sends).toHaveLength(1);
    await s.step(later);
    expect(s.sends).toHaveLength(2);
  });

  it("attaches the PDF when there's no APP_URL for a link", async () => {
    const s = setup();
    s.invoice({ lateReminders: [ON(0)] });
    await runRemindersStep({ ...s.deps, appUrl: null, recordEvent: s.recordEvent, today: s.today });
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].attachments).toBe(1);
    expect(s.sends[0].text).not.toContain("View and pay");
  });

  it("records a failed send once and doesn't retry it", async () => {
    const s = setup({ email: false });
    s.invoice({ lateReminders: [ON(0)] });
    await s.step(s.today);
    await s.step(s.today);
    expect(s.runs()).toHaveLength(1);
    expect(s.runs()[0].status).toBe("failed");
  });

  it("puts personal messages from FreshBooks reminders into the email", async () => {
    const s = setup();
    s.invoice({ lateReminders: [{ enabled: true, delay: 0, body: "Kindly pay this week." }] });
    await s.step(s.today);
    expect(s.sends[0].text).toContain("Kindly pay this week.");
  });

  it("schedules the alarm for the next reminder day", () => {
    const s = setup();
    s.invoice({ dueDate: addIsoDays(s.today, 3), lateReminders: [ON(1, "before")] });
    const now = Date.now();
    const at = remindersPendingAt(s.t.db, s.t.sqlite, now)!;
    expect(at).toBe(Date.parse(`${addIsoDays(s.today, 2)}T06:00:00Z`));
    s.invoice({ lateReminders: [ON(0)] });
    expect(remindersPendingAt(s.t.db, s.t.sqlite, now)).toBe(now + 2_000);
  });
});

describe("late fees", () => {
  it("works out percent of total, percent of outstanding and flat fees", () => {
    const amounts = { totalMinor: 100_000, outstandingMinor: 33_333 };
    expect(
      lateFeeMinor({ type: "percent", calculation_type: "total", value: "1.5" }, amounts),
    ).toBe(1_500);
    // 2% of 333.33 = 6.6666 → 6.67 (half away from zero, once)
    expect(
      lateFeeMinor({ type: "percent", calculation_type: "outstanding", value: "2" }, amounts),
    ).toBe(667);
    expect(lateFeeMinor({ type: "flat", calculation_type: "total", value: "25.00" }, amounts)).toBe(
      2_500,
    );
  });

  it("adds the fee once, as a line, N days after the due date, and the totals follow", async () => {
    const s = setup();
    const due = addIsoDays(s.today, -1);
    const i = s.invoice({
      dueDate: due,
      lateFee: {
        enabled: true,
        type: "percent",
        calculation_type: "outstanding",
        value: "10",
        days: 1,
      },
    });
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: i.sourceId,
      amount: "250.00",
      date: s.today,
    });
    await s.step(addIsoDays(due, 0));
    expect(s.inv(i.sourceId).lines).toHaveLength(1);

    await s.step(s.today);
    await s.step(s.today);
    await s.step(addIsoDays(s.today, 1));
    const after = s.inv(i.sourceId);
    expect(after.lines).toHaveLength(2);
    expect(after.lines[1]).toMatchObject({ name: "Late Fee", amount: "75.00" });
    expect(after.lines[1].description).toContain("10% of the outstanding balance ($750.00)");
    expect(any(after.lines[1].rawJson).late_fee).toBe(true);
    expect(after.amount).toBe("1075.00");
    expect(after.outstanding).toBe("825.00");
    expect(after.paymentStatus).toBe("partial");
    expect(any(after.rawJson).late_fee_applied).toMatchObject({ date: s.today, amount: "75.00" });
    expect(s.runs()).toMatchObject([{ kind: "late_fee", status: "applied", detail: "75.00" }]);
    // The audit trail (#171): the late fee line and the new total, added by Freshbos.
    const lateFee = s.recordEvent.mock.calls.find(([type]) => type === "invoices.late_fee")!;
    expect(lateFee[2]).toMatchObject({
      actor: "System (late fee)",
      audit: { action: "update", resource: "invoices", sourceId: i.sourceId },
    });
    expect(lateFee[2].audit.changes).toEqual(
      expect.arrayContaining([
        { field: "amount", from: "1000.00", to: "1075.00" },
        { field: "lines.2.amount", from: null, to: "75.00" },
      ]),
    );

    // The client's balance, the aging report and Accounts Receivable agree with the new balance.
    const client = any(getResource(s.t.db, "clients", s.client.sourceId));
    expect(JSON.stringify(client.outstandingBalanceJson)).toContain("825");
    const card = (r: ReturnType<typeof runReport>, label: string) =>
      Number(r.summaryCards?.find((c) => c.label === label)?.value);
    expect(card(runReport(s.t.db, "accounts-aging", { asOf: s.today }), "Total Outstanding")).toBe(
      825,
    );
    const ar = runReport(s.t.db, "balance-sheet", { asOf: s.today }).rows.find((r) =>
      /^Accounts Receivable/.test(r.label),
    );
    expect(Number(ar?.cells[0])).toBe(825);
  });

  it("keeps the fee out of the invoice discount, in the stored invoice and the editor's preview", async () => {
    const s = setup();
    const i = s.invoice({
      discountValue: "10",
      dueDate: addIsoDays(s.today, -1),
      lateFee: { enabled: true, type: "flat", value: "25", days: 1 },
      lines: [{ name: "Consulting", qty: 1, unitCost: 1000, taxName1: "GST", taxPercent1: 5 }],
    });
    expect(s.inv(i.sourceId).amount).toBe("945.00"); // (1000 - 100) + 5% GST
    await s.step(s.today);
    const after = s.inv(i.sourceId);
    // The discount stays 10% of the other lines; the fee is charged in full.
    expect(after.discountTotal).toBe("-100.00");
    expect(after.amount).toBe("970.00");
    // Editing the invoice later (e.g. a new discount) still leaves the fee alone.
    updateTypedResource(s.t.db, "invoices", i.sourceId, { discountValue: "20" });
    expect(s.inv(i.sourceId).amount).toBe("865.00"); // (1000 - 200) × 1.05 + 25
    const preview = computeDocumentTotals(
      [
        { name: "Consulting", rate: 1000, qty: 1, taxName1: "GST", taxPercent1: 5 },
        { name: "Late Fee", rate: 25, qty: 1 },
      ],
      { discountPercent: 20 },
    );
    expect(preview.total).toBe(865);
    expect(preview.discountAmount).toBe(200);
  });

  it("taxes the fee when the late fee has taxes", async () => {
    const s = setup();
    const i = s.invoice({
      dueDate: addIsoDays(s.today, -2),
      lateFee: {
        enabled: true,
        type: "flat",
        value: "20",
        days: 2,
        first_tax_name: "GST",
        first_tax_percent: "5",
      },
    });
    await s.step(s.today);
    const after = s.inv(i.sourceId);
    expect(after.lines[1]).toMatchObject({ name: "Late Fee", taxName1: "GST", taxAmount1: "1.00" });
    expect(after.amount).toBe("1021.00");
  });

  it("is counted as income in the profit and loss", async () => {
    const s = setup();
    const i = s.invoice({
      createDate: addIsoDays(s.today, -40),
      dueDate: addIsoDays(s.today, -1),
      lateFee: { enabled: true, type: "flat", value: "50", days: 1 },
    });
    const range = { start: addIsoDays(s.today, -60), end: s.today };
    const income = (r: ReturnType<typeof runReport>) =>
      Number(r.summaryCards?.find((c) => c.label === "Total Income")?.value);
    const before = income(runReport(s.t.db, "profit-loss", range));
    await s.step(s.today);
    expect(s.inv(i.sourceId).amount).toBe("1050.00");
    expect(income(runReport(s.t.db, "profit-loss", range)) - before).toBeCloseTo(50, 2);
  });

  it("never charges a paid, draft or already-charged invoice", async () => {
    const s = setup();
    const fee = { enabled: true, type: "flat", value: "25", days: 0 };
    const paid = s.invoice({ lateFee: fee });
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: paid.sourceId,
      amount: "1000.00",
      date: s.today,
    });
    const draft = s.invoice({ lateFee: fee, status: "draft" });
    // Imported from FreshBooks with its late fee already on it.
    const imported = s.invoice({
      lateFee: fee,
      lines: [
        { name: "Consulting", qty: 1, unitCost: 1000 },
        { name: "Late Fee", qty: 1, unitCost: 25 },
      ],
    });
    await s.step(s.today);
    expect(s.inv(paid.sourceId).lines).toHaveLength(1);
    expect(s.inv(draft.sourceId).lines).toHaveLength(1);
    expect(s.inv(imported.sourceId).lines).toHaveLength(2);
    expect(s.runs()).toMatchObject([{ status: "skipped", detail: "already on the invoice" }]);
  });

  it("doesn't add a fee to an invoice in a locked period (Settings → Accounting → Lock Date)", async () => {
    const s = setup();
    const i = s.invoice({ lateFee: { enabled: true, type: "flat", value: "25", days: 0 } });
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: s.today });
    await s.step(s.today);
    expect(s.inv(i.sourceId).lines).toHaveLength(1);
    expect(s.runs()).toMatchObject([{ status: "skipped", detail: "books locked" }]);
  });

  it("never charges twice when the due date moves after the fee", async () => {
    const s = setup();
    const i = s.invoice({ lateFee: { enabled: true, type: "flat", value: "25", days: 0 } });
    await s.step(s.today);
    updateTypedResource(s.t.db, "invoices", i.sourceId, { dueDate: addIsoDays(s.today, -1) });
    await s.step(s.today);
    expect(s.inv(i.sourceId).lines).toHaveLength(2);
  });

  it(`doesn't back-date a fee more than ${GRACE_DAYS} days late`, async () => {
    const s = setup();
    const i = s.invoice({
      dueDate: addIsoDays(s.today, -60),
      lateFee: { enabled: true, type: "flat", value: "25", days: 30 },
    });
    await s.step(s.today);
    expect(s.inv(i.sourceId).lines).toHaveLength(1);
    expect(s.runs()).toMatchObject([{ status: "skipped", detail: "missed" }]);
  });

  it("sends a same-day reminder with the fee included", async () => {
    const s = setup();
    s.invoice({
      lateReminders: [ON(0)],
      lateFee: { enabled: true, type: "flat", value: "25", days: 0 },
    });
    await s.step(s.today);
    expect(s.sends[0].text).toContain("$1,025.00");
  });
});

describe("Send Reminder action and settings API", () => {
  it("sends a one-off reminder for a sent invoice and refuses drafts", async () => {
    const t = createTestApp();
    apps.push(t);
    resetRateLimit("setup-ip:unknown");
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const sends: string[] = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sends.push(m.subject);
        return { messageId: "<m@example.com>" };
      }),
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const client = (
      await t.request("POST", "/api/resources/clients", {
        organization: "Globex",
        email: "jane@example.com",
      })
    ).json.data;
    const make = async (status: string) =>
      (
        await t.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status,
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        })
      ).json.data;
    const sent = await make("sent");
    const draft = await make("draft");

    const ok = await t.request(
      "POST",
      `/api/resources/invoices/${sent.sourceId}/actions/send_reminder`,
      {},
    );
    expect(ok.status).toBe(200);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain("Reminder: Invoice");
    // A one-off reminder doesn't use up the scheduled ones.
    expect(t.db.select().from(schema.invoiceAutomationRuns).all()).toHaveLength(0);
    const refused = await t.request(
      "POST",
      `/api/resources/invoices/${draft.sourceId}/actions/send_reminder`,
      {},
    );
    expect(refused.status).toBe(400);
    expect(String(refused.json.error)).toContain("draft");
    // Only on invoices.
    const wrong = await t.request(
      "POST",
      `/api/resources/clients/${client.sourceId}/actions/send_reminder`,
      {},
    );
    expect(wrong.status).toBe(400);

    const saved = await t.request("PUT", "/api/settings/reminders", {
      reminders: [{ enabled: true, delay: 500, when: "before" }],
    });
    expect(saved.status).toBe(200);
    const got = await t.request("GET", "/api/settings/reminders");
    expect(got.json.reminders).toHaveLength(3);
    expect(got.json.reminders[0]).toMatchObject({ enabled: true, delay: 365, when: "before" });
    expect((await t.request("PUT", "/api/settings/reminders", { subject: "Pay up" })).status).toBe(
      200,
    );
    const kept = await t.request("GET", "/api/settings/reminders");
    expect(kept.json.subject).toBe("Pay up");
    expect(kept.json.reminders[0].enabled).toBe(true);

    // Invoices made through the API take the new defaults; reminders can be set per invoice.
    const later = await make("sent");
    expect(normalizeReminders(later.lateRemindersJson)?.[0]).toMatchObject({ enabled: true });
    const own = await t.request("PUT", `/api/resources/invoices/${later.sourceId}`, {
      lateReminders: [{ enabled: false, delay: 1 }],
    });
    expect(own.status).toBe(200);
    expect(normalizeReminders(own.json.data.lateRemindersJson)).toEqual([
      { position: 1, enabled: false, delay: 1, when: "after", body: "" },
    ]);
  });

  it("runs from runInvoiceSteps for one invoice", async () => {
    const s = setup();
    const i = s.invoice({ lateReminders: [ON(0)] });
    const results = await runInvoiceSteps(s.deps, i.sourceId, { today: s.today });
    expect(results).toMatchObject([{ kind: "reminder", step: 1, status: "sent" }]);
  });
});

describe("in the client's language", () => {
  const french = (s: ReturnType<typeof setup>) =>
    s.t.db
      .update(schema.clients)
      .set({ language: "fr", pCountry: "FR" })
      .where(eq(schema.clients.sourceId, s.client.sourceId))
      .run();

  it("sends the built-in reminder in French, with French amounts", async () => {
    const s = setup();
    french(s);
    const due = addIsoDays(s.today, -3);
    const i = s.invoice({
      dueDate: due,
      currencyCode: "EUR",
      lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
      lateReminders: [ON(3)],
    });
    await s.step(s.today);
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].subject).toBe(
      `Rappel : la facture ${i.invoiceNumber} de Acme Inc. est en retard`,
    );
    const text = s.sends[0].text.replaceAll(/\s/g, " ");
    expect(text).toContain("Bonjour Jane,");
    expect(text).toContain("1 000,00 €");
    expect(text).toContain("est en retard de 3 jours");
    expect(text).toContain(
      "Consultez et payez la facture : https://books.example.com/view/invoice/",
    );
    expect(text).not.toMatch(/Your payment|View and pay/);
  });

  it("sends a reminder the business customised as written", async () => {
    const s = setup();
    french(s);
    writeSettingsSection(s.t.db, "reminders", {
      subject: "Payment reminder {{invoice_number}}",
      body: "Hello {{client_first_name}}, {{amount_due}} {{due_status}}.",
    });
    const i = s.invoice({
      dueDate: addIsoDays(s.today, -2),
      currencyCode: "EUR",
      lateReminders: [ON(2)],
    });
    await s.step(s.today);
    expect(s.sends[0].subject).toBe(`Payment reminder ${i.invoiceNumber}`);
    // The business's words stay as they are; the amount uses the client's formatting (as for #92).
    expect(s.sends[0].text.replaceAll(/\s/g, " ")).toContain(
      "Hello Jane, 1 000,00 € is 2 days overdue.",
    );
  });

  it("treats the saved built-in English text as not customised", async () => {
    const s = setup();
    french(s);
    writeSettingsSection(s.t.db, "reminders", normalizeRemindersSettings({}));
    s.invoice({ dueDate: addIsoDays(s.today, -1), lateReminders: [ON(1)] });
    await s.step(s.today);
    expect(s.sends[0].subject).toMatch(/^Rappel : /);
  });

  it("keeps English clients' reminders as they were", async () => {
    const s = setup();
    const i = s.invoice({ dueDate: addIsoDays(s.today, -1), lateReminders: [ON(1)] });
    await s.step(s.today);
    expect(s.sends[0].subject).toBe(
      `Reminder: Invoice ${i.invoiceNumber} from Acme Inc. is overdue`,
    );
    expect(s.sends[0].text).toContain("Hi Jane,");
    expect(s.sends[0].text).toContain("Your payment of $1,000.00 for invoice");
  });

  it("adds a French late fee line, known by its mark rather than its name", async () => {
    const s = setup();
    french(s);
    const fee = {
      enabled: true,
      type: "percent",
      calculation_type: "total",
      value: "1.5",
      days: 1,
    };
    const i = s.invoice({ dueDate: addIsoDays(s.today, -1), currencyCode: "EUR", lateFee: fee });
    await s.step(s.today);
    const after = s.inv(i.sourceId);
    expect(after.lines).toHaveLength(2);
    expect(after.lines[1]).toMatchObject({ name: "Frais de retard", amount: "15.00" });
    expect(after.lines[1].description.replaceAll(/\s/g, " ")).toBe(
      "Frais de retard de paiement : 1,5 % du total de la facture (1 000,00 €)",
    );
    expect(any(after.lines[1].rawJson).late_fee).toBe(true);
    expect(isLateFeeLine(after.lines[1])).toBe(true);

    // The editor reads the mark back and sends it on save.
    const paper = mapRawLinesToPaperLines(any(after.rawJson));
    expect(paper[1].lateFee).toBe(true);
    expect(paper[0].lateFee).toBeUndefined();

    // A save without the mark (the API, an older client) keeps it on the same line.
    updateTypedResource(s.t.db, "invoices", i.sourceId, {
      discountValue: "10",
      lines: [
        { name: "Consulting", qty: 1, unitCost: 1000 },
        { name: "Frais de retard", qty: 1, unitCost: 15 },
      ],
    });
    const edited = s.inv(i.sourceId);
    expect(any(edited.lines[1].rawJson).late_fee).toBe(true);
    // Still not discounted: (1000 - 100) + 15.
    expect(edited.amount).toBe("915.00");

    // Never added twice: the alarm recognises the translated line.
    updateTypedResource(s.t.db, "invoices", i.sourceId, { dueDate: addIsoDays(s.today, -2) });
    await s.step(s.today);
    expect(s.inv(i.sourceId).lines).toHaveLength(2);
  });

  it('still recognises an imported FreshBooks "Late Fee" line by its name', () => {
    expect(isLateFeeLine({ name: "Late Fee" })).toBe(true);
    expect(isLateFeeLine({ name: " late fee " })).toBe(true);
    expect(isLateFeeLine("Late Fee")).toBe(true);
    expect(isLateFeeLine({ name: "Frais de retard" })).toBe(false);
    expect(isLateFeeLine({ name: "Frais de retard", rawJson: { late_fee: true } })).toBe(true);
    expect(isLateFeeLine({ name: "Frais de retard", lateFee: true })).toBe(true);
  });
});

describe("deposits and late fees", () => {
  it("works a percentage deposit out on the total without the late fee", async () => {
    const s = setup();
    const i = s.invoice({
      dueDate: addIsoDays(s.today, -1),
      depositPercent: 30,
      lateFee: { enabled: true, type: "flat", value: "50", days: 1 },
    });
    expect(any(s.inv(i.sourceId).rawJson).depositAmount).toBe(300);
    await s.step(s.today);
    const after = s.inv(i.sourceId);
    expect(after.amount).toBe("1050.00");
    // The stored deposit, and what the client portal asks for, stay 30% of 1000.
    expect(any(after.rawJson)).toMatchObject({ depositPercent: 30, depositAmount: 300 });
    const row = s.t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, i.sourceId))
      .get()!;
    const choices = invoicePaymentChoices({ db: s.t.db } as never, row);
    expect(choices.depositMinor).toBe(30_000);

    // Saving the invoice again (the editor sends the percent) keeps it there too.
    updateTypedResource(s.t.db, "invoices", i.sourceId, {
      depositPercent: 30,
      lines: s.inv(i.sourceId).lines,
    });
    expect(any(s.inv(i.sourceId).rawJson).depositAmount).toBe(300);

    // And the editor's preview leaves the fee out of the deposit base.
    const preview = computeDocumentTotals([
      { name: "Consulting", rate: 1000, qty: 1 },
      { name: "Frais de retard", rate: 50, qty: 1, lateFee: true },
    ]);
    expect(preview.total).toBe(1050);
    expect(preview.depositBase).toBe(1000);
  });
});
