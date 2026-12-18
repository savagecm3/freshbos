/**
 * Recurring expenses (src/server/recurring/recurring-expenses.ts, ops in
 * src/server/ops/domain-recurring-expenses.ts). FreshBooks parity: an expense repeats weekly,
 * monthly, yearly or on a custom interval, for a number of times or until stopped.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { resetRateLimit } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  dueRecurringExpenses,
  recurringExpensesPendingAt,
  runRecurringExpense,
  runRecurringExpensesStep,
} from "./recurring-expenses";
import type { LockedSkip } from "./locked-skips";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

const any = (v: unknown) => v as Record<string, any>;

function setup() {
  const t = createTestApp();
  apps.push(t);
  t.db
    .insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Acme Inc.",
      baseCurrency: "USD",
      rawJson: { timezone: "UTC" },
    })
    .run();
  const category = any(createTypedResource(t.db, "expenseCategories", { category: "Software" }));
  const deps = { db: t.db, sqlite: t.sqlite };
  let n = 0;
  const template = (values: Partial<typeof schema.recurringExpenses.$inferInsert> = {}) => {
    const sourceId = `rexp-test-${++n}`;
    const now = new Date().toISOString();
    t.db
      .insert(schema.recurringExpenses)
      .values({
        sourceId,
        status: "active",
        frequency: "m",
        nextDate: "2027-01-31",
        staffSourceId: "u-staff",
        vendor: "Hosting Co",
        categorySourceId: category.sourceId,
        amount: "113.00",
        currencyCode: "USD",
        templateJson: {
          vendor: "Hosting Co",
          categorySourceId: category.sourceId,
          amount: "113.00",
          currencyCode: "USD",
          taxInclusive: true,
          taxName1: "Sales tax",
          taxPercent1: "13",
          taxAmount1: "13.00",
          notes: "Monthly hosting",
        },
        createdAt: now,
        updatedAt: now,
        ...values,
      })
      .run();
    return sourceId;
  };
  const get = (sourceId: string) =>
    t.db
      .select()
      .from(schema.recurringExpenses)
      .where(eq(schema.recurringExpenses.sourceId, sourceId))
      .get()!;
  const expensesOf = (sourceId: string) =>
    t.db
      .select()
      .from(schema.expenses)
      .all()
      .filter((e) => e.profileSourceId === sourceId)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return { t, deps, category, template, get, expensesOf };
}

describe("running a recurring expense", () => {
  it("creates a monthly expense once each month, keeping the day of the month", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template();

    expect(runRecurringExpense(deps, get(id), { today: "2027-01-30" })).toEqual([]);
    const first = runRecurringExpense(deps, get(id), { today: "2027-01-31" });
    expect(first).toHaveLength(1);
    expect(get(id)).toMatchObject({ nextDate: "2027-02-28", occurrences: 1, status: "active" });
    // Later the same day, and any day before the next date: nothing more.
    expect(runRecurringExpense(deps, get(id), { today: "2027-01-31" })).toEqual([]);
    expect(runRecurringExpense(deps, get(id), { today: "2027-02-27" })).toEqual([]);

    runRecurringExpense(deps, get(id), { today: "2027-02-28" });
    runRecurringExpense(deps, get(id), { today: "2027-03-31" });
    expect(expensesOf(id).map((e) => e.date)).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(get(id).nextDate).toBe("2027-04-30");
  });

  it("creates the template's expense: same amount, tax, vendor and owner, linked to the template", () => {
    const { t, deps, template, get, expensesOf, category } = setup();
    const id = template();
    runRecurringExpense(deps, get(id), { today: "2027-01-31" });
    const [expense] = expensesOf(id);
    expect(expense).toMatchObject({
      vendor: "Hosting Co",
      amount: "113.00",
      currencyCode: "USD",
      categorySourceId: category.sourceId,
      staffSourceId: "u-staff",
      notes: "Monthly hosting",
      date: "2027-01-31",
      profileSourceId: id,
    });
    const taxes = t.db
      .select()
      .from(schema.expenseTaxes)
      .all()
      .filter((x) => x.expenseSourceId === expense.sourceId);
    expect(taxes.map((x) => [x.taxName, Number(x.taxAmount)])).toEqual([["Sales tax", 13]]);
  });

  it("records each expense it makes in the audit trail, as the schedule (#171)", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template({ nextDate: "2027-01-31" });
    const events: Array<{ type: string; payload: Record<string, any> }> = [];
    runRecurringExpense(deps, get(id), {
      today: "2027-01-31",
      recordEvent: (type, _source, payload) => events.push({ type, payload }),
    });
    const [expense] = expensesOf(id);
    const audit = events.find((e) => e.type === "audit.expenses.create")!;
    expect(audit.payload).toMatchObject({
      actor: "System (recurring)",
      sourceId: expense!.sourceId,
      audit: { action: "create", resource: "expenses" },
    });
    expect(audit.payload.audit.changes).toContainEqual({
      field: "date",
      from: null,
      to: "2027-01-31",
    });
  });

  it("never creates the same date twice, even when a retried alarm runs it again", async () => {
    const { t, deps, template, get, expensesOf } = setup();
    const id = template({ nextDate: "2026-01-15" });

    await runRecurringExpensesStep({ ...deps, recordEvent: () => {} });
    const afterFirst = expensesOf(id).length;
    expect(afterFirst).toBeGreaterThan(0);
    await runRecurringExpensesStep({ ...deps, recordEvent: () => {} });
    expect(expensesOf(id)).toHaveLength(afterFirst);

    // The alarm retried with the template not yet moved on (e.g. it stopped mid-run).
    t.db
      .update(schema.recurringExpenses)
      .set({ nextDate: "2026-01-15", occurrences: 0 })
      .where(eq(schema.recurringExpenses.sourceId, id))
      .run();
    const rerun = runRecurringExpense(deps, get(id), { today: "2026-02-20" });
    expect(rerun.every((r) => r.skipped === "already-created")).toBe(true);
    expect(expensesOf(id)).toHaveLength(afterFirst);
  });

  it("catches up on missed dates, each expense on its own date", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template({ nextDate: "2026-10-15" });
    runRecurringExpense(deps, get(id), { today: "2027-01-20" });
    expect(expensesOf(id).map((e) => e.date)).toEqual([
      "2026-10-15",
      "2026-11-15",
      "2026-12-15",
      "2027-01-15",
    ]);
    expect(get(id)).toMatchObject({ nextDate: "2027-02-15", occurrences: 4 });
  });

  it("skips missed dates in locked books instead of back-dating into them", () => {
    const { t, deps, template, get, expensesOf } = setup();
    writeSettingsSection(t.db, "accounting", { financialLockDate: "2026-11-30" });
    const id = template({ nextDate: "2026-10-15" });
    const lockedSkips: LockedSkip[] = [];
    const results = runRecurringExpense(deps, get(id), { today: "2027-01-20", lockedSkips });
    expect(results.filter((r) => r.skipped === "books-locked").map((r) => r.date)).toEqual([
      "2026-10-15",
      "2026-11-15",
    ]);
    // Listed for the owner's notification.
    expect(lockedSkips).toEqual([
      {
        kind: "recurring_expense",
        sourceId: id,
        label: "Hosting Co",
        dates: ["2026-10-15", "2026-11-15"],
      },
    ]);
    expect(expensesOf(id).map((e) => e.date)).toEqual(["2026-12-15", "2027-01-15"]);
    expect(get(id)).toMatchObject({ nextDate: "2027-02-15", occurrences: 2 });
  });

  it("caps one run's catch-up, then carries on with the rest", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template({ nextDate: "2026-01-01", frequency: "w" });
    runRecurringExpense(deps, get(id), { today: "2026-12-31" });
    expect(expensesOf(id)).toHaveLength(24);
    runRecurringExpense(deps, get(id), { today: "2026-12-31" });
    expect(expensesOf(id)).toHaveLength(48);
  });

  it("stops after a number of expenses (How Many?) and is marked completed", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template({ nextDate: "2027-01-01", frequency: "y", totalOccurrences: 2 });
    runRecurringExpense(deps, get(id), { today: "2030-06-01" });
    expect(expensesOf(id).map((e) => e.date)).toEqual(["2027-01-01", "2028-01-01"]);
    expect(get(id)).toMatchObject({ status: "completed", nextDate: null, occurrences: 2 });
    expect(runRecurringExpense(deps, get(id), { today: "2031-01-01" })).toEqual([]);
  });

  it("stops at an end date", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template({ nextDate: "2027-01-05", frequency: "2w", endDate: "2027-02-10" });
    runRecurringExpense(deps, get(id), { today: "2027-03-01" });
    expect(expensesOf(id).map((e) => e.date)).toEqual(["2027-01-05", "2027-01-19", "2027-02-02"]);
    expect(get(id)).toMatchObject({ status: "completed", nextDate: null });
  });

  it("does nothing while paused, and paused templates don't wake the alarm", () => {
    const { deps, template, get, expensesOf } = setup();
    const id = template({ status: "paused", nextDate: "2026-01-01" });
    expect(dueRecurringExpenses(deps.db, "2027-01-01")).toEqual([]);
    expect(recurringExpensesPendingAt(deps.db)).toBeNull();
    expect(expensesOf(id)).toEqual([]);
    expect(get(id).status).toBe("paused");
  });

  it("wakes the alarm now when one is due, and on the next date otherwise", () => {
    const { deps, template } = setup();
    const now = Date.UTC(2027, 0, 10, 12);
    template({ nextDate: "2099-03-01" });
    const later = recurringExpensesPendingAt(deps.db, now)!;
    expect(new Date(later).toISOString()).toBe("2099-03-01T06:00:00.000Z");
    template({ nextDate: "2020-01-01" });
    expect(recurringExpensesPendingAt(deps.db, now)).toBe(now + 2_000);
  });

  it("pauses with the reason when the expense can't be created, and retries that date on resume", () => {
    const { t, deps, template, get, expensesOf, category } = setup();
    const id = template({ nextDate: "2027-01-31" });
    t.db
      .update(schema.expenseCategories)
      .set({ visibilityState: 1 })
      .where(eq(schema.expenseCategories.sourceId, category.sourceId))
      .run();
    const events: string[] = [];
    const results = runRecurringExpense(deps, get(id), {
      today: "2027-02-01",
      recordEvent: (type) => events.push(type),
    });
    expect(results[0].error).toMatch(/category/i);
    expect(get(id)).toMatchObject({ status: "paused", nextDate: "2027-01-31", occurrences: 0 });
    expect(get(id).lastError).toMatch(/category/i);
    expect(events).toEqual(["recurring_expense.failed"]);

    t.db
      .update(schema.expenseCategories)
      .set({ visibilityState: 0 })
      .where(eq(schema.expenseCategories.sourceId, category.sourceId))
      .run();
    t.db
      .update(schema.recurringExpenses)
      .set({ status: "active", lastError: null })
      .where(eq(schema.recurringExpenses.sourceId, id))
      .run();
    runRecurringExpense(deps, get(id), { today: "2027-02-01" });
    expect(expensesOf(id).map((e) => e.date)).toEqual(["2027-01-31"]);
  });
});

// ---------------------------------------------------------------------------
// API: /api/expenses/recurring
// ---------------------------------------------------------------------------

describe("recurring expenses API", () => {
  let t: ReturnType<typeof createTestApp>;
  let ownerCookie = "";
  let employeeCookie = "";
  let employeeId = "";
  let categoryId = "";

  const body = (over: Record<string, unknown> = {}) => ({
    frequency: "m",
    nextDate: "2099-01-15",
    totalOccurrences: 0,
    template: {
      vendor: "Cloud Storage Co",
      categorySourceId: categoryId,
      amount: "20.00",
      currencyCode: "USD",
      taxInclusive: true,
      notes: "Backups",
    },
    ...over,
  });

  beforeAll(async () => {
    t = createTestApp();
    resetRateLimit("setup-ip:unknown");
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    ownerCookie = t.getCookie();
    categoryId = (
      await t.request("POST", "/api/resources/expenseCategories", { category: "Software" })
    ).json.data.sourceId;
    const invite = await t.request("POST", "/api/team-members", {
      firstName: "Erin",
      lastName: "Example",
      email: "employee@example.com",
      role: "employee",
    });
    expect(invite.status).toBe(201);
    employeeId = invite.json.data.userSourceId;
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    employeeCookie = t.getCookie();
  });
  afterAll(() => t?.close());

  const asOwner = () => (t.setCookie(ownerCookie), t);
  const asEmployee = () => (t.setCookie(employeeCookie), t);

  it("creates a template from the expense form, normalising the frequency", async () => {
    const res = await asOwner().request(
      "POST",
      "/api/expenses/recurring",
      body({ frequency: "2W" }),
    );
    expect(res.status).toBe(201);
    expect(res.json.data).toMatchObject({
      status: "active",
      frequency: "2w",
      nextDate: "2099-01-15",
      vendor: "Cloud Storage Co",
      categoryName: "Software",
      amount: "20.00",
      occurrences: 0,
      expenseCount: 0,
    });
    const list = await asOwner().request("GET", "/api/expenses/recurring");
    expect(list.json.data.map((r: any) => r.sourceId)).toContain(res.json.data.sourceId);
  });

  it("rejects a schedule or expense it couldn't run", async () => {
    const bad = [
      body({ frequency: "fortnightly-ish" }),
      body({ nextDate: "next tuesday" }),
      body({ template: { vendor: "No amount", categorySourceId: categoryId } }),
      body({ template: { vendor: "No category", amount: "5.00" } }),
      body({ template: { vendor: "Gone", amount: "5.00", categorySourceId: "999999" } }),
    ];
    for (const b of bad) {
      expect((await asOwner().request("POST", "/api/expenses/recurring", b)).status).toBe(400);
    }
  });

  it("creates the first expense right away when the next date is today or earlier", async () => {
    const created = await asOwner().request(
      "POST",
      "/api/expenses/recurring",
      body({ nextDate: "2020-03-10", totalOccurrences: 1 }),
    );
    const id = created.json.data.sourceId;
    // The alarm does this in production; run the step it runs.
    await runRecurringExpensesStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
    const after = await asOwner().request("GET", `/api/expenses/recurring/${id}`);
    expect(after.json.data).toMatchObject({
      status: "completed",
      occurrences: 1,
      expenseCount: 1,
      lastExpenseDate: "2020-03-10",
    });
    const expenses = await asOwner().request("GET", "/api/expenses");
    const made = expenses.json.data.find((e: any) => e.profile_source_id === id);
    expect(made).toMatchObject({ vendor: "Cloud Storage Co", date: "2020-03-10", amount: "20.00" });
  });

  it("edits only what's to come, pauses and resumes, and deleting keeps the expenses", async () => {
    const id = (
      await asOwner().request("POST", "/api/expenses/recurring", body({ nextDate: "2020-01-01" }))
    ).json.data.sourceId;
    await runRecurringExpensesStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
    const made = (await asOwner().request("GET", "/api/expenses")).json.data.filter(
      (e: any) => e.profile_source_id === id,
    );
    expect(made.length).toBeGreaterThan(0);

    const edited = await asOwner().request("PUT", `/api/expenses/recurring/${id}`, {
      template: { ...body().template, amount: "25.00" },
      status: "paused",
    });
    expect(edited.status).toBe(200);
    expect(edited.json.data).toMatchObject({ amount: "25.00", status: "paused" });
    const unchanged = (await asOwner().request("GET", "/api/expenses")).json.data.filter(
      (e: any) => e.profile_source_id === id,
    );
    expect(unchanged.every((e: any) => e.amount === "20.00")).toBe(true);

    const resumed = await asOwner().request("PUT", `/api/expenses/recurring/${id}`, {
      status: "active",
    });
    expect(resumed.json.data.status).toBe("active");

    expect((await asOwner().request("DELETE", `/api/expenses/recurring/${id}`)).status).toBe(200);
    expect((await asOwner().request("GET", `/api/expenses/recurring/${id}`)).status).toBe(404);
    const kept = (await asOwner().request("GET", "/api/expenses")).json.data.filter(
      (e: any) => e.profile_source_id === id,
    );
    expect(kept).toHaveLength(made.length);
  });

  it("scopes templates like expenses: employees see and change only their own", async () => {
    const ownerTemplate = (await asOwner().request("POST", "/api/expenses/recurring", body())).json
      .data.sourceId;
    const mine = await asEmployee().request("POST", "/api/expenses/recurring", body());
    expect(mine.status).toBe(201);
    expect(mine.json.data.staffSourceId).toBe(employeeId);

    const list = await asEmployee().request("GET", "/api/expenses/recurring");
    expect(list.json.data.map((r: any) => r.sourceId)).toEqual([mine.json.data.sourceId]);
    for (const [method, payload] of [
      ["GET", undefined],
      ["PUT", { status: "paused" }],
    ] as const) {
      const res = await asEmployee().request(
        method,
        `/api/expenses/recurring/${ownerTemplate}`,
        payload,
      );
      expect(res.status).toBe(404);
    }
    // Like every record, deleting needs the role's delete permission (employees can pause instead).
    expect(
      (await asEmployee().request("DELETE", `/api/expenses/recurring/${ownerTemplate}`)).status,
    ).toBe(403);
    // The owner sees everyone's.
    const all = await asOwner().request("GET", "/api/expenses/recurring");
    expect(all.json.data.map((r: any) => r.sourceId)).toEqual(
      expect.arrayContaining([ownerTemplate, mine.json.data.sourceId]),
    );

    // The expenses it creates are the employee's own.
    t.db
      .update(schema.recurringExpenses)
      .set({ nextDate: "2020-05-01" })
      .where(eq(schema.recurringExpenses.sourceId, mine.json.data.sourceId))
      .run();
    await runRecurringExpensesStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
    const theirs = (await asEmployee().request("GET", "/api/expenses")).json.data.filter(
      (e: any) => e.profile_source_id === mine.json.data.sourceId,
    );
    expect(theirs.length).toBeGreaterThan(0);
    expect(theirs.every((e: any) => e.staff_source_id === employeeId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Team members leaving: FreshBooks deletes "recurring expenses created by a team member who is
// deleted" (https://support.freshbooks.com/hc/en-us/articles/216631488).
// ---------------------------------------------------------------------------

describe("when a team member leaves", () => {
  let t: ReturnType<typeof createTestApp>;
  let ownerCookie = "";
  let categoryId = "";

  beforeAll(async () => {
    t = createTestApp();
    resetRateLimit("setup-ip:unknown");
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    ownerCookie = t.getCookie();
    categoryId = (
      await t.request("POST", "/api/resources/expenseCategories", { category: "Software" })
    ).json.data.sourceId;
  });
  afterAll(() => t?.close());

  const template = {
    vendor: "Phone Plan Co",
    categorySourceId: "",
    amount: "30.00",
    currencyCode: "USD",
    taxInclusive: true,
  };

  /** Invites a member, signs them in, and has them set up a recurring expense that already ran once. */
  async function memberWithRecurringExpense(email: string) {
    t.setCookie(ownerCookie);
    const invite = await t.request("POST", "/api/team-members", {
      firstName: "Pat",
      lastName: "Example",
      email,
      role: "employee",
    });
    expect(invite.status).toBe(201);
    const userSourceId: string = invite.json.data.userSourceId;
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    const created = await t.request("POST", "/api/expenses/recurring", {
      frequency: "m",
      nextDate: "2020-01-10",
      totalOccurrences: 0,
      template: { ...template, categorySourceId: categoryId },
    });
    expect(created.status).toBe(201);
    await runRecurringExpensesStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
    t.setCookie(ownerCookie);
    return { userSourceId, recurringId: created.json.data.sourceId as string };
  }

  const recurringIds = () =>
    t.db
      .select()
      .from(schema.recurringExpenses)
      .all()
      .map((r) => r.sourceId);
  const expensesOf = (id: string) =>
    t.db
      .select()
      .from(schema.expenses)
      .all()
      .filter((e) => e.profileSourceId === id);

  it("deleting the member deletes their recurring expenses and keeps the expenses created", async () => {
    const owners = (
      await t.request("POST", "/api/expenses/recurring", {
        frequency: "m",
        nextDate: "2099-01-01",
        template: { ...template, categorySourceId: categoryId },
      })
    ).json.data.sourceId as string;
    const { userSourceId, recurringId } = await memberWithRecurringExpense("leaver@example.com");
    const made = expensesOf(recurringId).length;
    expect(made).toBeGreaterThan(0);

    expect((await t.request("DELETE", `/api/team-members/${userSourceId}`)).status).toBe(200);
    expect(recurringIds()).not.toContain(recurringId);
    expect(recurringIds()).toContain(owners);
    expect(expensesOf(recurringId)).toHaveLength(made);
    const runs = t.db
      .select()
      .from(schema.recurringExpenseRuns)
      .all()
      .filter((r) => r.profileSourceId === recurringId);
    expect(runs).toEqual([]);
  });

  it("archiving the member deletes them too, but a suspension keeps them", async () => {
    const archived = await memberWithRecurringExpense("archived@example.com");
    const suspended = await memberWithRecurringExpense("suspended@example.com");

    const put = (id: string, status: string) =>
      t.request("PUT", `/api/team-members/${id}`, { status });
    expect((await put(suspended.userSourceId, "Suspended")).status).toBe(200);
    expect((await put(archived.userSourceId, "Archived")).status).toBe(200);

    expect(recurringIds()).not.toContain(archived.recurringId);
    expect(expensesOf(archived.recurringId).length).toBeGreaterThan(0);
    expect(recurringIds()).toContain(suspended.recurringId);
  });
});
