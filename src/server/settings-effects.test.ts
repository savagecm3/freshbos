/**
 * Settings that change what the app does (issue #67, FreshBooks parity): Accounting → Lock Date,
 * Time Tracking → Round time, Recurring Templates → apply client credit. Payment Options (partial
 * payments, tips) are tested with the portal checkout in src/server/ops/public.test.ts and the
 * invoice templates in src/server/document-branding.test.ts.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { generateNow } from "./recurring/recurring";
import { createTypedResource, executeResourceAction, getResource } from "./repositories/resources";
import { valueUnbilledTime } from "./repositories/time-rates";
import { writeSettingsSection } from "./settings-store";
import { roundTimeSeconds } from "../shared/time-rates";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

describe("Accounting → Lock Date", () => {
  it("validates the date and clears it with an empty value", async () => {
    const app = await setupOwner();
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "June 30" }))
        .status,
    ).toBe(400);
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2025-02-30" }))
        .status,
    ).toBe(400);
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2025-12-31" }))
        .status,
    ).toBe(200);
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "" })).status,
    ).toBe(200);
  });

  it("blocks adding, editing and deleting transactions dated on or before it, and nothing after", async () => {
    const app = await setupOwner();
    const client = any(
      (await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json
        .data,
    );
    const newInvoice = async (createDate: string) =>
      app.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        createDate,
        dueDate: createDate,
        lines: [{ name: "Design", qty: 1, unitCost: 100 }],
      });
    const oldInvoice = any((await newInvoice("2025-06-15")).json.data);
    const oldExpense = any(
      (
        await app.request("POST", "/api/expenses", {
          vendor: "Paper Co",
          amount: 12,
          date: "2025-06-20",
        })
      ).json.data,
    );

    await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2025-06-30" });

    // Adding: in the locked period (the lock date itself included) it's refused and nothing is kept.
    const before = app.db.select().from(schema.invoices).all().length;
    const lockedCreate = await newInvoice("2025-06-30");
    expect(lockedCreate.status).toBe(409);
    expect(lockedCreate.json.error).toMatch(/locked through 2025-06-30/);
    expect(app.db.select().from(schema.invoices).all()).toHaveLength(before);
    expect(
      (
        await app.request("POST", "/api/expenses", {
          vendor: "Ink Co",
          amount: 3,
          date: "2025-01-02",
        })
      ).status,
    ).toBe(409);
    // After the lock date: fine.
    const open = await newInvoice("2025-07-01");
    expect(open.status).toBe(201);
    const openInvoice = any(open.json.data);

    // Editing a locked one, or moving an open one into the locked period.
    expect(
      (
        await app.request("PUT", `/api/resources/invoices/${oldInvoice.sourceId}`, {
          notes: "Changed",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request("PUT", `/api/resources/invoices/${openInvoice.sourceId}`, {
          createDate: "2025-06-01",
        })
      ).status,
    ).toBe(409);
    expect(any(getResource(app.db, "invoices", openInvoice.sourceId)).createDate).toBe(
      "2025-07-01",
    );
    expect(
      (await app.request("PUT", `/api/expenses/${oldExpense.sourceId}`, { amount: 99 })).status,
    ).toBe(409);

    // Deleting, or sending a locked draft into the books.
    expect((await app.request("DELETE", `/api/expenses/${oldExpense.sourceId}`)).status).toBe(409);
    expect(
      (await app.request("DELETE", `/api/resources/invoices/${oldInvoice.sourceId}`)).status,
    ).toBe(409);
    expect(
      (
        await app.request(
          "POST",
          `/api/resources/invoices/${oldInvoice.sourceId}/actions/mark_sent`,
          {},
        )
      ).status,
    ).toBe(409);

    // A payment made today on the old invoice is in an open period: allowed.
    const today = new Date().toISOString().slice(0, 10);
    expect(
      (
        await app.request("POST", "/api/resources/payments", {
          invoiceSourceId: oldInvoice.sourceId,
          amount: 10,
          date: today,
        })
      ).status,
    ).toBe(201);

    // Unlocking makes them editable again.
    await app.request("PUT", "/api/settings/accounting", { financialLockDate: "" });
    expect(
      (await app.request("PUT", `/api/expenses/${oldExpense.sourceId}`, { amount: 99 })).status,
    ).toBe(200);
  });
});

describe("Time Tracking → Round time", () => {
  it("rounds each entry up to the step, never down", () => {
    expect(roundTimeSeconds(0, 15)).toBe(0);
    expect(roundTimeSeconds(60, 15)).toBe(900);
    expect(roundTimeSeconds(900, 15)).toBe(900);
    expect(roundTimeSeconds(901, 15)).toBe(1800);
    expect(roundTimeSeconds(1234, 0)).toBe(1234);
    expect(roundTimeSeconds(7 * 60, 6)).toBe(12 * 60);
  });

  it("invoices and values billable time rounded up per entry; the logged time is unchanged", async () => {
    const app = await setupOwner();
    const db = app.db;
    const client = any(createTypedResource(db, "clients", { organization: "Acme Inc." }));
    const project = any(
      createTypedResource(db, "projects", {
        title: "Website",
        clientSourceId: client.sourceId,
        rate: 100,
      }),
    );
    // 20 minutes and 50 minutes.
    for (const duration of [1200, 3000]) {
      createTypedResource(db, "timeEntries", {
        projectSourceId: project.sourceId,
        clientSourceId: client.sourceId,
        startedAt: "2026-03-02T09:00:00Z",
        duration,
      });
    }
    const preview = async () =>
      any(
        await executeResourceAction(db, "projects", project.sourceId, "generate_invoice", {
          preview: true,
        }),
      );

    // No rounding (the default): 0.3333 h + 0.8333 h.
    let lines = (await preview()).preview.lines as Array<{ qty: number }>;
    expect(lines.map((l) => l.qty)).toEqual([0.3333, 0.8333]);
    expect(valueUnbilledTime(db).total.amount).toBe(116.66);

    expect((await app.request("PUT", "/api/settings/time-tracking", { roundTo: "7" })).status).toBe(
      400,
    );
    expect(
      (await app.request("PUT", "/api/settings/time-tracking", { roundTo: "15" })).status,
    ).toBe(200);
    // 20 min → 30 min (0.5 h), 50 min → 60 min (1 h): 150.00 at 100/h.
    lines = (await preview()).preview.lines as Array<{ qty: number }>;
    expect(lines.map((l) => l.qty)).toEqual([0.5, 1]);
    expect(valueUnbilledTime(db).total.amount).toBe(150);
    const invoice = any(
      await executeResourceAction(db, "projects", project.sourceId, "generate_invoice", {}),
    );
    expect(invoice.ok).toBe(true);
    expect(Number(any(getResource(db, "invoices", invoice.data.sourceId)).amount)).toBe(150);
    // The entries keep their logged durations.
    expect(
      db
        .select()
        .from(schema.timeEntries)
        .all()
        .map((e) => Number(e.duration)),
    ).toEqual([1200, 3000]);
  });
});

describe("Recurring Templates → apply client credit", () => {
  async function setupTemplate() {
    const app = await setupOwner();
    const db = app.db;
    const client = any(
      createTypedResource(db, "clients", { organization: "Globex", email: "ap@example.com" }),
    );
    // Two credits: 30 + 25 = 55 available.
    createTypedResource(db, "creditNotes", { clientSourceId: client.sourceId, amount: 30 });
    createTypedResource(db, "creditNotes", { clientSourceId: client.sourceId, amount: 25 });
    const template = any(
      createTypedResource(db, "recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        lines: [{ name: "Retainer", qty: 1, unitCost: 100 }],
      }),
    );
    return { app, db, template };
  }

  it("applies the client's credit to each new recurring invoice (on by default, like FreshBooks)", async () => {
    const { app, db, template } = await setupTemplate();
    const result = await generateNow({ db, sqlite: app.sqlite }, template.sourceId);
    expect(result.creditApplied).toBe("55.00");
    const inv = any(getResource(db, "invoices", result.invoiceSourceId!));
    expect(Number(inv.outstanding)).toBe(45);
  });

  it("leaves the credit alone when the setting is off", async () => {
    const { app, db, template } = await setupTemplate();
    writeSettingsSection(db, "recurring-templates", { autoApplyCredits: false });
    const result = await generateNow({ db, sqlite: app.sqlite }, template.sourceId);
    expect(result.creditApplied).toBeUndefined();
    expect(Number(any(getResource(db, "invoices", result.invoiceSourceId!)).outstanding)).toBe(100);
  });
});
