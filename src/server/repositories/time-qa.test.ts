/**
 * QA pass on projects, time tracking, items and retainers. Each test pins a bug from that pass:
 * one rate rule everywhere, invoice <-> time links, billed amounts, the billed-time lock, restores,
 * budgets and retainers.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { generateRetainerInvoice } from "../recurring/retainers";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import type { Report } from "./reports";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getResource,
  listResources,
  summarizeDashboard,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup(rawJson: Record<string, unknown> = {}) {
  t?.close();
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson })
    .run();
  return t.db;
}
type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;
const create = (
  db: Db,
  resource: Parameters<typeof createTypedResource>[1],
  body: Record<string, unknown>,
) => any(createTypedResource(db, resource, body));
const entry = (db: Db, body: Record<string, unknown>) =>
  create(db, "timeEntries", { startedAt: "2024-04-01T09:00:00Z", ...body });
const action = async (
  db: Db,
  resource: Parameters<typeof executeResourceAction>[1],
  id: string,
  name: string,
  body: Record<string, unknown> = {},
) => any(await executeResourceAction(db, resource, id, name, body));
const retainerInvoice = async (db: Db, id: string, body: Record<string, unknown> = {}) =>
  any(await generateRetainerInvoice({ db, sqlite: t!.sqlite }, id, body, "2030-01-01"));
const te = (db: Db, id: string) => any(getResource(db, "timeEntries", id));
const proj = (db: Db, id: string) => any(getResource(db, "projects", id));
const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);

describe("one rate rule everywhere", () => {
  /**
   * The same unbilled time, valued by every path that puts money on time: the dashboard (card and
   * /api/dashboard summary), Time Entry Details, the Time Tracking modal (generate_invoice by client),
   * the project page (generate_invoice on each project) and the invoice it creates.
   */
  function seed() {
    const db = setup({ defaultHourlyRate: 50 });
    const member = createTeamMemberRecord(
      db,
      { email: "sam@example.com", firstName: "Sam", billableRate: 90 },
      { status: "Active" },
    );
    const c = create(db, "clients", { organization: "Acme Inc." });
    const design = create(db, "services", { name: "Design", rate: 100 });
    const byProject = create(db, "projects", {
      title: "Website",
      clientSourceId: c.sourceId,
      rate: 130,
      billingMethod: "project_rate",
    });
    const byService = create(db, "projects", {
      title: "App",
      clientSourceId: c.sourceId,
      rate: 999,
      billingMethod: "service_rate",
    });
    const byMember = create(db, "projects", {
      title: "Support",
      clientSourceId: c.sourceId,
      rate: 70,
      billingMethod: "team_member_rate",
    });
    const flat = create(db, "projects", {
      title: "Logo pack",
      clientSourceId: c.sourceId,
      projectType: "fixed_price",
      fixedPrice: 2500,
    });
    const who = { identitySourceId: member.userSourceId };
    // project_rate: 1.5 h × 130 = 195.00, even with a service on it
    entry(db, {
      projectSourceId: byProject.sourceId,
      serviceSourceId: design.sourceId,
      duration: 5400,
      ...who,
    });
    // service_rate: 0.3333 h × 100 = 33.33
    entry(db, {
      projectSourceId: byService.sourceId,
      serviceSourceId: design.sourceId,
      duration: 1200,
      ...who,
    });
    // team_member_rate: 28 s = 0.0078 h × 90 = 0.70
    entry(db, { projectSourceId: byMember.sourceId, duration: 28, ...who });
    // no project, no service: team member 90 before the business default: 2 h × 90 = 180.00
    entry(db, { clientSourceId: c.sourceId, duration: 7200, ...who });
    // flat rate: covered by the 2,500.00 fixed price
    entry(db, { projectSourceId: flat.sourceId, duration: 10800 });
    return { db, c, projects: [byProject, byService, byMember, flat], flat };
  }
  const hourlyTotal = 409.03; // 195.00 + 33.33 + 0.70 + 180.00

  it("the dashboard, reports, modal, project page and invoice agree", async () => {
    const { db, c, projects, flat } = seed();
    const dashboard = summarizeDashboard(db, "USD", { year: 2024 }).unbilledTime.billableAmount;
    expect(dashboard).toBe(2909.03);

    const report = runReport(db, "time-entry-details", YEAR);
    // The report values time, not flat prices: flat-rate time shows "Flat rate".
    expect(card(report, "Billable Value")).toBeCloseTo(hourlyTotal, 2);
    expect(report.rows.some((r) => r.cells.includes("Flat rate"))).toBe(true);

    const modal = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
      preview: true,
    });
    expect(modal.preview.total).toBe(dashboard);

    let projectPage = 0;
    for (const p of projects) {
      const res = await action(db, "projects", p.sourceId, "generate_invoice", { preview: true });
      projectPage += res.preview.total;
    }
    const noProject = await action(db, "timeEntries", "all", "generate_invoice", {
      timeEntryIds: db
        .select()
        .from(schema.timeEntries)
        .all()
        .filter((e) => !e.projectSourceId)
        .map((e) => e.sourceId),
      preview: true,
    });
    expect(Math.round((projectPage + noProject.preview.total) * 100) / 100).toBe(dashboard);
    // The projects list shows each project's unbilled amount with the same rule.
    const listed =
      (listResources(db, "projects") as any[]).reduce(
        (sum, p) => sum + Math.round(p.unbilledAmount * 100),
        0,
      ) / 100;
    expect(Math.round((listed + noProject.preview.total) * 100) / 100).toBe(dashboard);

    const inv = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
    });
    expect(inv.ok).toBe(true);
    expect(Number(inv.data.amount)).toBe(dashboard);
    // Billed time is now shown at what it was invoiced for: the whole invoice.
    expect(card(runReport(db, "time-entry-details", YEAR), "Billable Value")).toBe(dashboard);
    expect(summarizeDashboard(db, "USD", { year: 2024 }).unbilledTime.billableAmount).toBe(0);
    expect(proj(db, flat.sourceId).billedAmount).toBe("2500.00");
  });

  it("an explicit rate overrides hourly time but not flat-rate time", async () => {
    const { db, c } = seed();
    const res = await action(db, "timeEntries", "all", "generate_invoice", {
      clientSourceId: c.sourceId,
      rate: 10,
      preview: true,
    });
    // 15.00 + 3.33 + 0.08 + 20.00 = 38.41 at 10/h, plus the 2,500.00 flat price
    expect(res.preview.total).toBe(2538.41);
  });
});

describe("invoice <-> time links", () => {
  async function billed(db: Db) {
    const c = create(db, "clients", { organization: "Acme Inc." });
    const p = create(db, "projects", { title: "Website", clientSourceId: c.sourceId, rate: 100 });
    const a = entry(db, { projectSourceId: p.sourceId, duration: 3600, note: "Wireframes" });
    const b = entry(db, { projectSourceId: p.sourceId, duration: 1800, note: "Copy" });
    const res = await action(db, "projects", p.sourceId, "generate_invoice");
    return { c, p, a, b, inv: any(res.data) };
  }

  // Was a bug (major): removing a time line from an invoice left its entry billed on that invoice.
  it("removing a time line from an invoice releases that entry", async () => {
    const db = setup();
    const { p, a, b, inv } = await billed(db);
    expect(proj(db, p.sourceId).billedAmount).toBe("150.00");
    const keep = inv.lines.filter((l: any) => (l.modernTimeEntriesJson ?? []).includes(b.sourceId));
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: keep.map((l: any) => ({
        name: l.name,
        description: l.description,
        qty: l.quantity,
        unitCost: l.unitCostAmount,
        modernTimeEntries: l.modernTimeEntriesJson,
      })),
    });
    expect(te(db, a.sourceId)).toMatchObject({ billed: false, invoiceSourceId: null });
    expect(te(db, b.sourceId)).toMatchObject({ billed: true, invoiceSourceId: inv.sourceId });
    expect(proj(db, p.sourceId).billedAmount).toBe("50.00");
    expect(proj(db, p.sourceId).billedStatus).toBe("partially_billed");
  });

  it("an editor that doesn't send links keeps each line's time by position and name", async () => {
    const db = setup();
    const { a, b, inv } = await billed(db);
    // Same lines, a changed description, no modernTimeEntries: nothing is released.
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: inv.lines.map((l: any) => ({
        name: l.name,
        description: `${l.description}!`,
        qty: l.quantity,
        unitCost: l.unitCostAmount,
      })),
    });
    expect(te(db, a.sourceId).billed).toBe(true);
    expect(te(db, b.sourceId).billed).toBe(true);
    // A discount-only update keeps the links too.
    updateTypedResource(db, "invoices", inv.sourceId, { discountValue: 10 });
    expect(te(db, a.sourceId).invoiceSourceId).toBe(inv.sourceId);
  });

  // Was a bug (major): POST /invoices with modernTimeEntries billed time that was already on another invoice.
  it("creating an invoice refuses time that is already billed", async () => {
    const db = setup();
    const { a, inv } = await billed(db);
    expect(() =>
      create(db, "invoices", {
        lines: [{ name: "Again", qty: 1, unitCost: 100, modernTimeEntries: [a.sourceId] }],
      }),
    ).toThrow(/already billed on invoice/);
    expect(te(db, a.sourceId).invoiceSourceId).toBe(inv.sourceId);
    expect(db.select().from(schema.invoices).all()).toHaveLength(1);
  });

  it("adding time billed elsewhere to an invoice is refused", async () => {
    const db = setup();
    const { a } = await billed(db);
    const other = create(db, "invoices", { lines: [{ name: "Other", qty: 1, unitCost: 5 }] });
    expect(() =>
      updateTypedResource(db, "invoices", other.sourceId, {
        lines: [{ name: "Steal", qty: 1, unitCost: 5, modernTimeEntries: [a.sourceId] }],
      }),
    ).toThrow(/already billed/);
  });

  // Was a bug (major): generate_invoice with explicit ids could re-bill time.
  it("generate_invoice refuses a selection with billed time, and bills only the selection", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const c = create(db, "clients", { organization: "Acme Inc." });
    const x = entry(db, { clientSourceId: c.sourceId, duration: 3600 });
    const y = entry(db, { clientSourceId: c.sourceId, duration: 3600 });
    entry(db, { clientSourceId: c.sourceId, duration: 3600 });
    const first = await action(db, "timeEntries", "all", "generate_invoice", {
      timeEntryIds: [x.sourceId, y.sourceId],
    });
    expect(first.data.amount).toBe("200.00");
    expect(first.data.lines).toHaveLength(2);
    const again = await action(db, "timeEntries", "all", "generate_invoice", {
      timeEntryIds: [x.sourceId],
    });
    expect(again.ok).toBe(false);
  });

  it("one invoice is for one client", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const a = create(db, "clients", { organization: "Acme Inc." });
    const b = create(db, "clients", { organization: "Globex" });
    const x = entry(db, { clientSourceId: a.sourceId, duration: 3600 });
    const y = entry(db, { clientSourceId: b.sourceId, duration: 3600 });
    const res = await action(db, "timeEntries", "all", "generate_invoice", {
      timeEntryIds: [x.sourceId, y.sourceId],
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/more than one client/);
  });
});

describe("project billed amount and flat-rate projects", () => {
  // Was a bug (major): billedAmount was never written, so the "already billed" warning never fired and a
  // flat-rate project could be billed twice.
  it("a flat-rate project is billed once unless rebill is asked for", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Globex" });
    const p = create(db, "projects", {
      title: "Logo pack",
      clientSourceId: c.sourceId,
      projectType: "fixed_price",
      fixedPrice: 2500,
    });
    const first = await action(db, "projects", p.sourceId, "generate_invoice");
    expect(first.ok).toBe(true);
    expect(first.data.amount).toBe("2500.00");
    expect(proj(db, p.sourceId)).toMatchObject({ billedAmount: "2500.00", billedStatus: "billed" });

    const second = await action(db, "projects", p.sourceId, "generate_invoice");
    expect(second).toMatchObject({ ok: false, code: "already_billed" });
    expect(db.select().from(schema.invoices).all()).toHaveLength(1);

    const rebill = await action(db, "projects", p.sourceId, "generate_invoice", { rebill: true });
    expect(rebill.ok).toBe(true);
    expect(proj(db, p.sourceId).billedAmount).toBe("5000.00");

    deleteTypedResource(db, "invoices", rebill.data.sourceId);
    deleteTypedResource(db, "invoices", first.data.sourceId);
    expect(proj(db, p.sourceId)).toMatchObject({ billedAmount: "0.00", billedStatus: "unbilled" });
  });

  it("the project invoice can carry the project's billable expenses (extraLines)", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const p = create(db, "projects", { title: "Website", clientSourceId: c.sourceId, rate: 100 });
    entry(db, { projectSourceId: p.sourceId, duration: 3600 });
    const exp = create(db, "expenses", {
      amount: 40,
      date: "2024-04-02",
      vendor: "Example Supplies",
      projectSourceId: p.sourceId,
    });
    const res = await action(db, "projects", p.sourceId, "generate_invoice", {
      extraLines: [
        {
          name: "Example Supplies",
          qty: 1,
          unitCost: 40,
          expenseSourceId: exp.sourceId,
          modernTimeEntries: ["999"],
        },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.data.amount).toBe("140.00");
    expect(any(db.select().from(schema.expenses).all()[0]).invoiceSourceId).toBe(res.data.sourceId);
    // Only expenses: still allowed.
    const exp2 = create(db, "expenses", {
      amount: 10,
      date: "2024-04-02",
      vendor: "Example Supplies",
      projectSourceId: p.sourceId,
    });
    const only = await action(db, "projects", p.sourceId, "generate_invoice", {
      extraLines: [{ name: "X", qty: 1, unitCost: 10, expenseSourceId: exp2.sourceId }],
    });
    expect(only.data.amount).toBe("10.00");
  });

  it("an hourly project's billed amount follows its invoices", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const p = create(db, "projects", { title: "Website", clientSourceId: c.sourceId, rate: 130 });
    entry(db, { projectSourceId: p.sourceId, duration: 3600 * 54.5 });
    const res = await action(db, "projects", p.sourceId, "generate_invoice");
    expect(proj(db, p.sourceId)).toMatchObject({ billedAmount: "7085.00", billedStatus: "billed" });
    deleteTypedResource(db, "invoices", res.data.sourceId);
    expect(proj(db, p.sourceId)).toMatchObject({ billedAmount: "0.00", billedStatus: "unbilled" });
  });

  it("new projects are hourly unless asked to be flat-rate, and save the hours budget", () => {
    const db = setup();
    const hourly = create(db, "projects", { title: "A", rate: 100 });
    expect(hourly.projectType).toBe("hourly_rate");
    expect(hourly.billingMethod).toBe("project_rate");
    // Was a bug: the form sends budget_hours, the server read `budget` (seconds) and dropped it.
    const flat = create(db, "projects", {
      title: "B",
      projectType: "fixed_price",
      fixedPrice: 500,
      budgetHours: 40,
    });
    expect(flat.projectType).toBe("fixed_price");
    expect(flat.budget).toBe(String(40 * 3600));
    const edited = any(updateTypedResource(db, "projects", flat.sourceId, { budgetHours: 12.5 }));
    expect(edited.budget).toBe(String(12.5 * 3600));
    expect(any(updateTypedResource(db, "projects", flat.sourceId, { title: "B2" })).budget).toBe(
      String(12.5 * 3600),
    );
  });
});

describe("editing time entries", () => {
  // Was a bug (major): the update ignored startedAt, so an entry's date could never change.
  it("note, client, project, service, billable flag and date can change", () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const p = create(db, "projects", { title: "Website", clientSourceId: c.sourceId });
    const s = create(db, "services", { name: "Design" });
    const e = entry(db, { duration: 3600 });
    const out = any(
      updateTypedResource(db, "timeEntries", e.sourceId, {
        note: "Moved",
        clientSourceId: c.sourceId,
        projectSourceId: p.sourceId,
        serviceSourceId: s.sourceId,
        billable: false,
        startedAt: "2024-03-15",
      }),
    );
    expect(out).toMatchObject({
      note: "Moved",
      clientSourceId: c.sourceId,
      projectSourceId: p.sourceId,
      serviceSourceId: s.sourceId,
      billable: false,
    });
    // A date keeps the time of day.
    expect(out.startedAt).toBe("2024-03-15T09:00:00Z");
    expect(out.localStartedAt).toBe("2024-03-15T09:00:00");
    expect(proj(db, p.sourceId).loggedDuration).toBe(3600);
  });

  // Was a bug (major): billed time could be edited or deleted, so the invoice no longer matched it.
  it("billed time is locked until it is removed from its invoice", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const e = entry(db, { duration: 3600 });
    const inv = (await action(db, "timeEntries", e.sourceId, "generate_invoice")).data;
    expect(() => updateTypedResource(db, "timeEntries", e.sourceId, { duration: 60 })).toThrow(
      /billed on invoice .* can't change/,
    );
    expect(() =>
      updateTypedResource(db, "timeEntries", e.sourceId, { startedAt: "2024-05-01" }),
    ).toThrow(/date/);
    expect(() => updateTypedResource(db, "timeEntries", e.sourceId, { billed: false })).toThrow(
      /billed status/,
    );
    expect(() => deleteTypedResource(db, "timeEntries", e.sourceId)).toThrow(
      /Remove it from the invoice/,
    );
    expect((await action(db, "timeEntries", e.sourceId, "mark_unbilled")).ok).toBe(false);
    // The note isn't billed: it can change.
    expect(
      any(updateTypedResource(db, "timeEntries", e.sourceId, { note: "Fixed typo" })).note,
    ).toBe("Fixed typo");
    // Re-sending unchanged values is fine (a form that sends everything).
    updateTypedResource(db, "timeEntries", e.sourceId, { duration: 3600, billable: true });

    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Other", qty: 1, unitCost: 5, modernTimeEntries: [] }],
    });
    expect(any(updateTypedResource(db, "timeEntries", e.sourceId, { duration: 60 })).duration).toBe(
      60,
    );
  });

  it("time marked billed by hand is unlocked by marking it unbilled", async () => {
    const db = setup();
    const e = entry(db, { duration: 3600 });
    await action(db, "timeEntries", e.sourceId, "mark_billed");
    expect(() => updateTypedResource(db, "timeEntries", e.sourceId, { duration: 60 })).toThrow(
      /Mark it unbilled first/,
    );
    expect((await action(db, "timeEntries", e.sourceId, "mark_unbilled")).ok).toBe(true);
    expect(any(updateTypedResource(db, "timeEntries", e.sourceId, { duration: 60 })).duration).toBe(
      60,
    );
  });

  // Was a bug (minor): the list gave non-billable time status "unbilled".
  it("non-billable time is listed as non-billable", () => {
    const db = setup();
    entry(db, { duration: 60, billable: false });
    expect((listResources(db, "timeEntries") as any[])[0].status).toBe("non-billable");
  });
});

describe("restoring and required names", () => {
  // Was a bug (major): archived projects could not be brought back.
  it("an archived project shows in the archived view and can be restored", () => {
    const db = setup();
    const p = create(db, "projects", { title: "Old site" });
    updateTypedResource(db, "projects", p.sourceId, { visibilityState: 2 });
    expect(listResources(db, "projects")).toHaveLength(0);
    expect(listResources(db, "projects", undefined, { visibilityState: "archived" })).toHaveLength(
      1,
    );
    updateTypedResource(db, "projects", p.sourceId, { visibilityState: 0 });
    expect(listResources(db, "projects")).toHaveLength(1);
  });

  it("a deleted project shows in the deleted view and can be restored", () => {
    const db = setup();
    const p = create(db, "projects", { title: "Old site" });
    deleteTypedResource(db, "projects", p.sourceId);
    expect(listResources(db, "projects")).toHaveLength(0);
    expect(listResources(db, "projects", undefined, { visibilityState: "deleted" })).toHaveLength(
      1,
    );
    expect(listResources(db, "projects", undefined, { visibilityState: "archived" })).toHaveLength(
      0,
    );
    updateTypedResource(db, "projects", p.sourceId, { visibilityState: 0 });
    expect(listResources(db, "projects")).toHaveLength(1);
  });

  it("a deleted item shows in the deleted view and can be restored", () => {
    const db = setup();
    const i = create(db, "items", { name: "Widget", unitCost: 5 });
    deleteTypedResource(db, "items", i.sourceId);
    expect(listResources(db, "items")).toHaveLength(0);
    expect(listResources(db, "items", undefined, { visibilityState: "deleted" })).toHaveLength(1);
    updateTypedResource(db, "items", i.sourceId, { visibilityState: 0 });
    expect(listResources(db, "items")).toHaveLength(1);
  });

  // Was a bug (minor): empty names became "New Project" / "Item".
  it("projects and items need a name", () => {
    const db = setup();
    expect(() => create(db, "projects", { title: "  " })).toThrow(/name is required/);
    expect(() => create(db, "items", { name: "" })).toThrow(/name is required/);
    const p = create(db, "projects", { title: "Site" });
    expect(() => updateTypedResource(db, "projects", p.sourceId, { title: "" })).toThrow(
      /name is required/,
    );
  });

  // Was a bug (minor): an item's tax couldn't be changed after it was created.
  it("an item's tax can be changed and removed", () => {
    const db = setup();
    const tax = create(db, "taxes", { name: "VAT", amount: "20" });
    const i = create(db, "items", { name: "Widget", unitCost: 5 });
    expect(
      any(updateTypedResource(db, "items", i.sourceId, { tax1SourceId: tax.sourceId }))
        .tax1SourceId,
    ).toBe(tax.sourceId);
    expect(
      any(updateTypedResource(db, "items", i.sourceId, { tax1SourceId: "" })).tax1SourceId,
    ).toBe("0");
  });
});

describe("retainers", () => {
  // Was a bug (major): the form's monthlyHours / excessRate were dropped, and invoicing never advanced the period.
  it("saves included hours and excess rate, shows them on the invoice and moves to the next period", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Initech" });
    const r = create(db, "retainers", {
      clientSourceId: c.sourceId,
      startDate: "2024-01-31",
      frequency: "Monthly",
      monthlyHours: 10,
      excessRate: 150,
      amount: 1500,
    });
    expect(r).toMatchObject({
      hoursBudget: "10",
      rateAmount: "150.00",
      nextIssueDate: "2024-01-31",
    });

    const res = await retainerInvoice(db, r.sourceId);
    expect(res.ok).toBe(true);
    expect(res.data.amount).toBe("1500.00");
    expect(res.data.lines[0].description).toMatch(/10 hrs included/);
    expect(res.data.lines[0].description).toMatch(/150\.00\/hr/);
    expect(any(getResource(db, "retainers", r.sourceId)).nextIssueDate).toBe("2024-02-29");

    await retainerInvoice(db, r.sourceId);
    expect(any(getResource(db, "retainers", r.sourceId)).nextIssueDate).toBe("2024-03-31");
  });

  it("won't invoice a period that hasn't started unless asked to", async () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Initech" });
    const r = create(db, "retainers", {
      clientSourceId: c.sourceId,
      startDate: "2999-01-01",
      amount: 100,
    });
    expect(await retainerInvoice(db, r.sourceId)).toMatchObject({
      ok: false,
      code: "not_due",
    });
    expect((await retainerInvoice(db, r.sourceId, { early: true })).ok).toBe(true);
  });
});
