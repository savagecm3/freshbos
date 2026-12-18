import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource, getResource, updateTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp } from "../test-utils";
import {
  addMonths,
  dueProfiles,
  fillDatePlaceholders,
  generateNow,
  nextIssueDate,
  parseFrequency,
  recurringPendingAt,
  runProfile,
  runRecurringStep,
} from "./recurring";
import type { LockedSkip } from "./locked-skips";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

const any = (v: unknown) => v as Record<string, any>;

function setup(opts: { email?: boolean } = {}) {
  const t = createTestApp();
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
  const sends: Array<{ to: string[]; subject: string }> = [];
  if (opts.email) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sends.push({ to: m.to, subject: m.subject });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }
  const client = any(
    createTypedResource(t.db, "clients", { organization: "Globex", email: "ap@example.com" }),
  );
  const template = (body: Record<string, unknown>) =>
    any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        lines: [{ name: "Retainer for ::month:: ::year::", qty: 1, unitCost: 1500 }],
        ...body,
      }),
    );
  const deps = { db: t.db, sqlite: t.sqlite };
  const invoices = () =>
    t.db
      .select()
      .from(schema.invoices)
      .all()
      .filter((i) => (i.visibilityState ?? 0) === 0);
  const profile = (id: string) =>
    t.db
      .select()
      .from(schema.recurringProfiles)
      .all()
      .find((p) => p.sourceId === id)!;
  return { t, deps, client, template, invoices, profile, sends };
}

describe("schedule math", () => {
  it("parses FreshBooks frequencies", () => {
    expect(parseFrequency("m")).toEqual({ count: 1, unit: "m" });
    expect(parseFrequency("2w")).toEqual({ count: 2, unit: "w" });
    expect(parseFrequency("3M")).toEqual({ count: 3, unit: "m" });
    expect(parseFrequency("Quarterly")).toEqual({ count: 3, unit: "m" });
    expect(parseFrequency("once in a blue moon")).toBeNull();
    expect(parseFrequency("0m")).toBeNull();
  });

  it("keeps the template's day of the month and clamps short months", () => {
    expect(nextIssueDate("2027-01-31", "m", 31)).toBe("2027-02-28");
    expect(nextIssueDate("2027-02-28", "m", 31)).toBe("2027-03-31");
    expect(nextIssueDate("2028-01-31", "m", 31)).toBe("2028-02-29");
    expect(nextIssueDate("2027-03-15", "3m")).toBe("2027-06-15");
    expect(nextIssueDate("2027-12-20", "2w")).toBe("2028-01-03");
    expect(nextIssueDate("2028-02-29", "y", 29)).toBe("2029-02-28");
    expect(addMonths("2027-11-30", 3)).toBe("2028-02-29");
  });

  it("fills FreshBooks date placeholders from the issue date", () => {
    const text =
      "Hosting ::month:: ::year:: (renews ::month+1::, next year ::year+1::, day ::day::)";
    expect(fillDatePlaceholders(text, "2027-12-05")).toBe(
      "Hosting December 2027 (renews January, next year 2028, day 5)",
    );
    expect(fillDatePlaceholders("::month-1::", "2027-01-10")).toBe("December");
    expect(fillDatePlaceholders("no placeholders", "2027-01-10")).toBe("no placeholders");
  });
});

describe("issuing recurring invoices", () => {
  it("issues a due template's invoice with filled-in lines, then moves the date on", async () => {
    const { deps, template, invoices, profile, client } = setup();
    const tpl = template({ nextDate: "2027-01-31", notes: "Thanks for ::month::" });
    const results = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    expect(results).toHaveLength(1);
    const [inv] = invoices();
    const full = any(getResource(deps.db, "invoices", inv.sourceId));
    expect(full).toMatchObject({
      clientSourceId: client.sourceId,
      createDate: "2027-01-31",
      dueDate: "2027-03-02",
      amount: "1500.00",
      notes: "Thanks for January",
    });
    expect(full.lines[0].name).toBe("Retainer for January 2027");
    expect(full.displayStatus ?? full.status).toMatch(/draft/i);
    expect(profile(tpl.sourceId)).toMatchObject({ nextDate: "2027-02-28", occurrences: 1 });
  });

  it("never issues the same date twice, even when run again", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2027-01-01" });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-01" });
    // Simulate a retried alarm that still sees the old next date.
    const stale = { ...profile(tpl.sourceId), nextDate: "2027-01-01" };
    const again = await runProfile(deps, stale, { today: "2027-01-01" });
    expect(again[0].skipped).toBe("already-issued");
    expect(invoices()).toHaveLength(1);
  });

  it("emails the invoice when the template sends automatically", async () => {
    const { deps, template, invoices, profile, sends } = setup({ email: true });
    const tpl = template({ nextDate: "2027-01-01", sendEmail: true });
    const [r] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-01" });
    expect(r.sent).toBe(true);
    expect(sends).toHaveLength(1);
    expect(sends[0].to).toEqual(["ap@example.com"]);
    expect(invoices()[0].displayStatus).toBe("sent");
  });

  it("leaves a draft when it was meant to be emailed but email isn't set up", async () => {
    const { deps, template, invoices, profile } = setup();
    const events: string[] = [];
    const tpl = template({ nextDate: "2027-01-01", sendEmail: true });
    const [r] = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-01-01",
      recordEvent: (type) => void events.push(type),
    });
    expect(r.sent).toBe(false);
    expect(r.sendError).toMatch(/not configured/i);
    expect(events).toContain("recurring.send_failed");
    expect(invoices()[0].displayStatus).toMatch(/draft/i);
  });

  it("records the invoice it issues in the audit trail, as the schedule (#171)", async () => {
    const { deps, template, profile } = setup();
    const events: Array<{ type: string; payload: Record<string, any> }> = [];
    const tpl = template({ nextDate: "2027-01-01" });
    const [r] = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-01-01",
      recordEvent: (type, _source, payload) => void events.push({ type, payload }),
    });
    const created = events.find((e) => e.type === "audit.invoices.create")!;
    expect(created.payload).toMatchObject({
      actor: "System (recurring)",
      sourceId: r!.invoiceSourceId,
      audit: { action: "create", resource: "invoices" },
    });
    expect(created.payload.audit.changes).toContainEqual(
      expect.objectContaining({ field: "createDate", from: null, to: "2027-01-01" }),
    );
  });

  it("catches up missed dates but only emails the most recent one", async () => {
    const { deps, template, invoices, profile, sends } = setup({ email: true });
    const tpl = template({ nextDate: "2027-01-15", sendEmail: true });
    const results = await runProfile(deps, profile(tpl.sourceId), { today: "2027-04-20" });
    expect(results.map((r) => r.issueDate)).toEqual([
      "2027-01-15",
      "2027-02-15",
      "2027-03-15",
      "2027-04-15",
    ]);
    expect(invoices()).toHaveLength(4);
    expect(sends).toHaveLength(1);
    expect(results.map((r) => r.sent)).toEqual([false, false, false, true]);
    expect(profile(tpl.sourceId).nextDate).toBe("2027-05-15");
  });

  it("skips missed dates in locked books instead of back-dating into them", async () => {
    const { t, deps, template, invoices, profile } = setup();
    writeSettingsSection(t.db, "accounting", { financialLockDate: "2027-02-28" });
    const tpl = template({ nextDate: "2027-01-15" });
    const lockedSkips: LockedSkip[] = [];
    const results = await runProfile(deps, profile(tpl.sourceId), {
      today: "2027-04-20",
      lockedSkips,
    });
    expect(results.map((r) => r.issueDate)).toEqual(["2027-03-15", "2027-04-15"]);
    expect(lockedSkips).toMatchObject([
      { kind: "recurring_invoice", sourceId: tpl.sourceId, dates: ["2027-01-15", "2027-02-15"] },
    ]);
    expect(invoices().map((i) => i.createDate)).toEqual(["2027-03-15", "2027-04-15"]);
    expect(profile(tpl.sourceId)).toMatchObject({ nextDate: "2027-05-15", occurrences: 2 });
  });

  it("stops after the template's number of invoices and marks it completed", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2027-01-01", totalOccurrences: 2 });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-06-01" });
    expect(invoices()).toHaveLength(2);
    expect(profile(tpl.sourceId)).toMatchObject({
      status: "completed",
      occurrences: 2,
      nextDate: null,
    });
    expect(dueProfiles(deps.db, "2027-12-31")).toHaveLength(0);
  });

  it("does nothing for templates without a next date (imported) or that are paused", async () => {
    const { deps, template, invoices, t } = setup();
    template({ nextDate: null });
    const paused = template({ nextDate: "2027-01-01" });
    t.db.update(schema.recurringProfiles).set({ nextDate: null }).run();
    t.db
      .update(schema.recurringProfiles)
      .set({ nextDate: "2027-01-01", status: "disabled" })
      .where(eq(schema.recurringProfiles.sourceId, paused.sourceId))
      .run();
    await runRecurringStep({ ...deps, recordEvent: () => {} });
    expect(invoices()).toHaveLength(0);
  });

  it("schedules the alarm for the next issue date, or now when something is due", () => {
    const { deps, template } = setup();
    expect(recurringPendingAt(deps.db)).toBeNull();
    template({ nextDate: "2999-01-01" });
    const at = recurringPendingAt(deps.db, Date.UTC(2026, 0, 1))!;
    expect(new Date(at).toISOString()).toBe("2999-01-01T06:00:00.000Z");
    template({ nextDate: "2000-01-01" });
    const now = Date.now();
    expect(recurringPendingAt(deps.db, now)).toBe(now + 2_000);
  });

  it("'Generate now' issues a draft dated today and counts it", async () => {
    const { deps, template, invoices, profile } = setup();
    const tpl = template({ nextDate: "2999-01-01" });
    const r = await generateNow(deps, tpl.sourceId);
    expect(r.invoiceSourceId).toBeTruthy();
    expect(invoices()).toHaveLength(1);
    expect(profile(tpl.sourceId)).toMatchObject({ occurrences: 1, nextDate: "2999-01-01" });
    await expect(generateNow(deps, tpl.sourceId)).rejects.toThrow(/already issued/);
  });

  it("saves auto-bill when a template is edited", () => {
    const { t, template, profile } = setup();
    const tpl = template({ autoBill: true });
    expect(profile(tpl.sourceId).autoBill).toBe(true);
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { autoBill: false });
    expect(profile(tpl.sourceId).autoBill).toBe(false);
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { description: "Retainer" });
    expect(profile(tpl.sourceId).autoBill).toBe(false);
  });
});
