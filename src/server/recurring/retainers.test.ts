import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getResource,
  updateTypedResource,
} from "../repositories/resources";
import { retainerPeriodsWithUsage, retainerUsage } from "../repositories/retainer-usage";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp } from "../test-utils";
import {
  dueRetainers,
  generateRetainerInvoice,
  invoiceRetainerExcess,
  retainersPendingAt,
  runRetainer,
  runRetainersStep,
} from "./retainers";
import type { LockedSkip } from "./locked-skips";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

const any = (v: unknown) => v as Record<string, any>;
const HOUR = 3600;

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
  const sends: string[] = [];
  if (opts.email) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sends.push(m.subject);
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
  const retainer = (body: Record<string, unknown> = {}) =>
    any(
      createTypedResource(t.db, "retainers", {
        clientSourceId: client.sourceId,
        title: "Monthly support",
        startDate: "2027-01-01",
        frequency: "Monthly",
        monthlyHours: 10,
        excessRate: 150,
        amount: 1500,
        ...body,
      }),
    );
  const row = (id: string) =>
    t.db
      .select()
      .from(schema.retainers)
      .all()
      .find((r) => r.sourceId === id)!;
  const invoices = () =>
    t.db
      .select()
      .from(schema.invoices)
      .all()
      .filter((i) => (i.visibilityState ?? 0) === 0);
  const time = (body: Record<string, unknown>) =>
    any(
      createTypedResource(t.db, "timeEntries", {
        clientSourceId: client.sourceId,
        startedAt: "2027-01-10T09:00:00Z",
        duration: HOUR,
        ...body,
      }),
    );
  const periods = (id: string, today: string) =>
    retainerPeriodsWithUsage(t.db, today, [id]).get(id) ?? [];
  const deps = { db: t.db, sqlite: t.sqlite };
  return { t, deps, client, retainer, row, invoices, time, periods, sends };
}

describe("drawdown math", () => {
  it("draws time down against the included hours", () => {
    expect(retainerUsage(10, 150, 4 * HOUR)).toMatchObject({
      usedHours: 4,
      remainingHours: 6,
      excessHours: 0,
      excessAmount: 0,
    });
  });

  it("bills hours past the included ones at the excess rate, to the cent", () => {
    // 12h 20m against 10h: 2.3333 h excess x 150 = 350.00 (hours to 4 decimals, rounded once).
    expect(retainerUsage(10, 150, 12 * HOUR + 20 * 60)).toMatchObject({
      usedHours: 12.3333,
      remainingHours: 0,
      excessSeconds: 2 * HOUR + 20 * 60,
      excessHours: 2.3333,
      excessAmount: 350,
    });
  });

  it("has nothing to bill without an excess rate, and no limit without included hours", () => {
    expect(retainerUsage(10, null, 12 * HOUR)).toMatchObject({ excessHours: 2, excessAmount: 0 });
    expect(retainerUsage(null, 150, 12 * HOUR)).toMatchObject({
      includedHours: null,
      excessSeconds: 0,
      excessAmount: 0,
    });
  });
});

describe("retainer periods", () => {
  it("issues the period's invoice on the next issue date and moves to the next period", async () => {
    const { deps, retainer, row, invoices } = setup();
    const r = retainer({ startDate: "2027-01-31" });
    expect(dueRetainers(deps.db, "2027-01-30")).toHaveLength(0);
    expect(dueRetainers(deps.db, "2027-01-31")).toHaveLength(1);

    const results = await runRetainer(deps, row(r.sourceId), { today: "2027-01-31" });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ periodStart: "2027-01-31", periodEnd: "2027-02-28" });
    const inv = any(getResource(deps.db, "invoices", results[0].invoiceSourceId!));
    expect(inv).toMatchObject({ amount: "1500.00", createDate: "2027-01-31", status: "draft" });
    expect(inv.lines[0].description).toMatch(/2027-01-31 to 2027-02-27/);
    expect(inv.lines[0].description).toMatch(/10 hrs included/);
    // Monthly periods keep the start date's day: Jan 31 -> Feb 28 -> Mar 31.
    expect(row(r.sourceId).nextIssueDate).toBe("2027-02-28");
    await runRetainer(deps, row(r.sourceId), { today: "2027-02-28" });
    expect(row(r.sourceId).nextIssueDate).toBe("2027-03-31");
    expect(invoices()).toHaveLength(2);
  });

  it("is idempotent: a retried alarm never issues a period twice", async () => {
    const { deps, retainer, row, invoices } = setup();
    const r = retainer();
    await runRetainer(deps, row(r.sourceId), { today: "2027-01-05" });
    await runRetainer(deps, row(r.sourceId), { today: "2027-01-05" });
    expect(invoices()).toHaveLength(1);
    // The alarm died after writing the period but before moving the date on: the rerun skips it.
    updateTypedResource(deps.db, "retainers", r.sourceId, { nextIssueDate: "2027-01-01" });
    const again = await runRetainer(deps, row(r.sourceId), { today: "2027-01-05" });
    expect(again[0].skipped).toBe("already-issued");
    expect(invoices()).toHaveLength(1);
    expect(row(r.sourceId).nextIssueDate).toBe("2027-02-01");
  });

  it("catches up missed periods but emails only the latest when sending automatically", async () => {
    const { deps, retainer, row, invoices, sends } = setup({ email: true });
    const r = retainer({ sendEmail: true });
    const results = await runRetainer(deps, row(r.sourceId), { today: "2027-03-15" });
    expect(results.map((x) => x.periodStart)).toEqual(["2027-01-01", "2027-02-01", "2027-03-01"]);
    expect(results.map((x) => x.sent)).toEqual([false, false, true]);
    expect(sends).toHaveLength(1);
    expect(invoices().map((i) => i.status)).toEqual(["draft", "draft", "sent"]);
  });

  it("skips missed periods in locked books instead of back-dating into them", async () => {
    const { t, deps, retainer, row, invoices } = setup();
    writeSettingsSection(t.db, "accounting", { financialLockDate: "2027-01-31" });
    const r = retainer();
    const lockedSkips: LockedSkip[] = [];
    const results = await runRetainer(deps, row(r.sourceId), { today: "2027-03-15", lockedSkips });
    expect(results.map((x) => x.periodStart)).toEqual(["2027-02-01", "2027-03-01"]);
    expect(lockedSkips).toMatchObject([
      { kind: "retainer", sourceId: r.sourceId, dates: ["2027-01-01"] },
    ]);
    expect(invoices().map((i) => i.createDate)).toEqual(["2027-02-01", "2027-03-01"]);
    expect(row(r.sourceId).nextIssueDate).toBe("2027-04-01");
  });

  it("leaves invoices as drafts when not sending automatically", async () => {
    const { deps, retainer, row, invoices, sends } = setup({ email: true });
    const r = retainer();
    await runRetainer(deps, row(r.sourceId), { today: "2027-01-01" });
    expect(sends).toHaveLength(0);
    expect(invoices()[0].status).toBe("draft");
  });

  it("stops after the number of invoices and becomes inactive", async () => {
    const { deps, retainer, row, invoices } = setup();
    const r = retainer({ numberOfInvoices: 2 });
    await runRetainer(deps, row(r.sourceId), { today: "2027-06-01" });
    expect(invoices()).toHaveLength(2);
    expect(row(r.sourceId)).toMatchObject({ status: "inactive", nextIssueDate: null });
    expect(dueRetainers(deps.db, "2027-12-01")).toHaveLength(0);
  });

  it("skips inactive and deleted retainers, and the alarm step runs due ones", async () => {
    const { deps, retainer, invoices } = setup();
    retainer({ status: "inactive" });
    const gone = retainer();
    deleteTypedResource(deps.db, "retainers", gone.sourceId);
    const live = retainer({ startDate: "2020-01-01" });
    const events: string[] = [];
    await runRetainersStep({ ...deps, recordEvent: (type) => events.push(type) });
    expect(events).toContain("retainer.issued");
    expect(new Set(invoices().map((i) => i.clientSourceId))).toEqual(
      new Set([live.clientSourceId]),
    );
    // The schedule after the catch-up is in the future: the alarm comes back for it.
    expect(retainersPendingAt(deps.db, Date.now())).toBeGreaterThan(Date.now());
  });

  it("invoicing by hand bills the next period and records it", async () => {
    const { deps, retainer, periods } = setup();
    const r = retainer();
    const res = await generateRetainerInvoice(deps, r.sourceId, {}, "2027-01-05");
    expect(res).toMatchObject({ ok: true, nextIssueDate: "2027-02-01" });
    expect(periods(r.sourceId, "2027-01-05")[0]).toMatchObject({
      periodStart: "2027-01-01",
      invoiceSourceId: res.invoiceSourceId,
      current: true,
    });
  });
});

describe("time drawdown", () => {
  it("applies a client's time to the active retainer and marks it billed", async () => {
    const { deps, retainer, time } = setup();
    const r = retainer();
    const e = time({});
    expect(e).toMatchObject({ retainerId: r.sourceId, billed: true });
    // Before the retainer's start date, opted out, or non-billable: not applied.
    expect(time({ startedAt: "2026-12-31T09:00:00Z" })).toMatchObject({
      retainerId: null,
      billed: false,
    });
    expect(time({ applyToRetainer: false })).toMatchObject({ retainerId: null, billed: false });
    expect(time({ billable: false })).toMatchObject({ retainerId: null });
    // Retainer time never goes on an hourly invoice.
    const res = any(
      await executeResourceAction(deps.db, "timeEntries", e.sourceId, "generate_invoice", {}),
    );
    expect(res.ok).toBe(false);
  });

  it("applies project time only when the project is set to apply it to the retainer", () => {
    const { deps, client, retainer, time } = setup();
    const r = retainer();
    const p1 = any(
      createTypedResource(deps.db, "projects", { title: "Site", clientSourceId: client.sourceId }),
    );
    const p2 = any(
      createTypedResource(deps.db, "projects", {
        title: "Support",
        clientSourceId: client.sourceId,
        retainerId: r.sourceId,
      }),
    );
    expect(time({ projectSourceId: p1.sourceId }).retainerId).toBeNull();
    expect(time({ projectSourceId: p2.sourceId }).retainerId).toBe(r.sourceId);
  });

  it("saves a project's Apply time to retainer setting, only for its own client's retainer", () => {
    const { deps, client, retainer, time } = setup();
    const r = retainer();
    const other = any(createTypedResource(deps.db, "clients", { organization: "Initech" }));
    const p = any(
      createTypedResource(deps.db, "projects", { title: "Site", clientSourceId: client.sourceId }),
    );
    expect(p.retainerId).toBeNull();
    const on = any(
      updateTypedResource(deps.db, "projects", p.sourceId, { retainerId: r.sourceId }),
    );
    expect(on.retainerId).toBe(r.sourceId);
    expect(time({ projectSourceId: p.sourceId }).retainerId).toBe(r.sourceId);
    // Other fields leave it alone; null turns it off.
    expect(
      any(updateTypedResource(deps.db, "projects", p.sourceId, { title: "Site v2" })).retainerId,
    ).toBe(r.sourceId);
    expect(
      any(updateTypedResource(deps.db, "projects", p.sourceId, { retainerId: null })).retainerId,
    ).toBeNull();
    expect(time({ projectSourceId: p.sourceId }).retainerId).toBeNull();
    expect(() =>
      createTypedResource(deps.db, "projects", {
        title: "Elsewhere",
        clientSourceId: other.sourceId,
        retainerId: r.sourceId,
      }),
    ).toThrow(/own client/);
    expect(() =>
      updateTypedResource(deps.db, "projects", p.sourceId, { retainerId: "999" }),
    ).toThrow(/not found/);
  });

  it("turns Apply to retainer off and on again from the edit form", () => {
    const { deps, retainer, time } = setup();
    const r = retainer();
    const e = time({ applyToRetainer: false });
    expect(e).toMatchObject({ retainerId: null, billed: false });
    expect(e.rawJson.apply_to_retainer).toBe(false);
    const on = any(
      updateTypedResource(deps.db, "timeEntries", e.sourceId, { applyToRetainer: true }),
    );
    expect(on).toMatchObject({ retainerId: r.sourceId, billed: true });
    expect(on.rawJson.apply_to_retainer).toBe(true);
  });

  it("keeps retainer time editable and deletable, and takes it off when opted out", () => {
    const { deps, retainer, time } = setup();
    retainer();
    const e = time({});
    const edited = any(
      updateTypedResource(deps.db, "timeEntries", e.sourceId, { duration: 2 * HOUR }),
    );
    expect(edited).toMatchObject({ duration: 2 * HOUR, billed: true });
    const off = any(
      updateTypedResource(deps.db, "timeEntries", e.sourceId, { applyToRetainer: false }),
    );
    expect(off).toMatchObject({ retainerId: null, billed: false });
    const back = any(
      updateTypedResource(deps.db, "timeEntries", e.sourceId, { applyToRetainer: true }),
    );
    expect(back.billed).toBe(true);
    deleteTypedResource(deps.db, "timeEntries", e.sourceId);
    expect(getResource(deps.db, "timeEntries", e.sourceId)).toBeUndefined();
  });

  it("Mark as Unbilled takes time off the retainer", async () => {
    const { deps, retainer, time } = setup();
    retainer();
    const e = time({});
    await executeResourceAction(deps.db, "timeEntries", e.sourceId, "mark_unbilled", {});
    expect(any(getResource(deps.db, "timeEntries", e.sourceId))).toMatchObject({
      billed: false,
      retainerId: null,
    });
  });
});

describe("usage per period, rollover and overage", () => {
  it("counts each period's time separately: unused hours don't roll over", async () => {
    const { deps, retainer, row, time, periods } = setup();
    const r = retainer();
    await runRetainer(deps, row(r.sourceId), { today: "2027-02-01" });
    time({ startedAt: "2027-01-10T09:00:00Z", duration: 4 * HOUR });
    time({ startedAt: "2027-02-03T09:00:00Z", duration: 3 * HOUR });
    const [feb, jan] = periods(r.sourceId, "2027-02-10");
    expect(jan.usage).toMatchObject({ usedHours: 4, remainingHours: 6, excessHours: 0 });
    expect(jan.ended).toBe(true);
    // February starts from its own 10 hours, not 10 + January's unused 6.
    expect(feb.usage).toMatchObject({ usedHours: 3, remainingHours: 7 });
    expect(feb.current).toBe(true);
  });

  it("invoices excess hours at the excess rate once the period has ended, once", async () => {
    const { deps, retainer, row, time, periods } = setup();
    const r = retainer();
    await runRetainer(deps, row(r.sourceId), { today: "2027-01-01" });
    time({ startedAt: "2027-01-10T09:00:00Z", duration: 8 * HOUR });
    time({ startedAt: "2027-01-20T09:00:00Z", duration: 4.5 * HOUR });
    expect(periods(r.sourceId, "2027-01-25")[0].usage).toMatchObject({
      usedHours: 12.5,
      excessHours: 2.5,
      excessAmount: 375,
    });

    expect(
      invoiceRetainerExcess(deps.db, r.sourceId, { periodStart: "2027-01-01" }, "2027-01-25"),
    ).toMatchObject({ ok: false, code: "not_ended" });

    const res = invoiceRetainerExcess(deps.db, r.sourceId, {}, "2027-02-02");
    expect(res.ok).toBe(true);
    const inv = any(res.data);
    expect(inv.amount).toBe("375.00");
    expect(inv.lines[0]).toMatchObject({ qty: "2.5", unitCost: "150.00" });
    expect(periods(r.sourceId, "2027-02-02")[0]).toMatchObject({
      excessInvoiceSourceId: res.invoiceSourceId,
      canInvoiceExcess: false,
    });
    expect(
      invoiceRetainerExcess(deps.db, r.sourceId, { periodStart: "2027-01-01" }, "2027-02-02"),
    ).toMatchObject({ ok: false, code: "already_billed" });

    // A deleted excess invoice frees the hours to bill again.
    deleteTypedResource(deps.db, "invoices", res.invoiceSourceId as string);
    expect(periods(r.sourceId, "2027-02-02")[0].canInvoiceExcess).toBe(true);
  });

  it("uses the terms a period started with, not later edits", async () => {
    const { deps, retainer, row, time, periods } = setup();
    const r = retainer();
    await runRetainer(deps, row(r.sourceId), { today: "2027-01-01" });
    updateTypedResource(deps.db, "retainers", r.sourceId, { monthlyHours: 20 });
    time({ duration: 12 * HOUR });
    expect(periods(r.sourceId, "2027-01-15")[0].usage.excessHours).toBe(2);
  });

  it("shows periods and the current one on the retainer", async () => {
    const { deps, retainer, row } = setup();
    const r = retainer({ startDate: "2020-01-01", numberOfInvoices: 1 });
    await runRetainer(deps, row(r.sourceId), { today: "2020-01-01" });
    const full = any(getResource(deps.db, "retainers", r.sourceId));
    expect(full.periods).toHaveLength(1);
    expect(full.currentPeriod.periodStart).toBe("2020-01-01");
  });
});
