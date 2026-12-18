/**
 * Expenses and bills parity (#135): mileage trips valued at CRA / HMRC / IRS rates (or a custom
 * rate) and recorded as expenses, with editable rates and a Mileage report; bulk edits of vendor,
 * client, project and taxes; and bills read from a scanned document.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { resetRateLimit } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let employeeCookie = "";
let clientId = "";

const as = (cookie: string) => {
  t.setCookie(cookie);
  return t;
};
const req = (cookie: string, method: string, path: string, body?: unknown) =>
  as(cookie).request(method, path, body);
const expense = (id: string) =>
  t.sqlite.prepare("SELECT * FROM expenses WHERE source_id = ?").get(id) as Record<string, any>;
const events = (type: string) =>
  (
    t.sqlite
      .prepare("SELECT payload_json FROM app_events WHERE type = ? ORDER BY id")
      .all(type) as Array<{ payload_json: string }>
  ).map((r) => JSON.parse(r.payload_json));

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  ensureDefaultExpenseCategories(t.db);
  clientId = (
    await req(ownerCookie, "POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data.sourceId;
  const invite = await req(ownerCookie, "POST", "/api/team-members", {
    firstName: "Jane",
    lastName: "Tester",
    email: "employee@example.com",
    role: "employee",
  });
  expect(invite.status).toBe(201);
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  employeeCookie = t.getCookie();
});

afterAll(() => t?.close());

describe("mileage", () => {
  it("values a trip at the IRS rate on its date and records it as an expense", async () => {
    const res = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2026-03-02",
      distance: "40",
      rateId: "US",
      purpose: "Client meeting",
      startLocation: "Office",
      endLocation: "Acme Inc.",
      clientSourceId: clientId,
      billable: true,
    });
    expect(res.status).toBe(201);
    const trip = res.json.data;
    expect(trip).toMatchObject({
      unit: "mi",
      rate: "0.725",
      amount: "29.00",
      currency_code: "USD",
    });
    const exp = expense(trip.expense_source_id);
    expect(exp).toMatchObject({
      vendor: "Mileage",
      amount: "29.00",
      currency_code: "USD",
      date: "2026-03-02",
      client_source_id: clientId,
      billable: 1,
    });
    expect(exp.notes).toMatch(/40 mi × 0.725.*Client meeting \(Office → Acme Inc\.\)/);
    // Travel is the default category when there's no vehicle category.
    const cat = t.sqlite
      .prepare("SELECT category FROM expense_categories WHERE source_id = ?")
      .get(exp.category_source_id) as { category: string };
    expect(cat.category).toBe("Travel");
    // The expense is announced like any other (webhooks: expense.create).
    expect(events("expenses.create").some((e) => e.sourceId === trip.expense_source_id)).toBe(true);

    // After 1 July 2026 the IRS rate is 76¢.
    const july = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2026-07-15",
      distance: 10,
      rateId: "US",
    });
    expect(july.json.data).toMatchObject({ rate: "0.76", amount: "7.60" });
  });

  it("drops to the lower CRA rate past 5,000 km in the year, counting the driver's earlier trips", async () => {
    const first = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2026-02-01",
      distance: 4950,
      rateId: "CA",
    });
    expect(first.json.data).toMatchObject({ unit: "km", amount: "3613.50", currency_code: "CAD" });
    const second = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2026-02-10",
      distance: 100,
      rateId: "CA",
    });
    expect(second.json.data).toMatchObject({
      amount: "70.00",
      rate_breakdown: "50 km × 0.73 + 50 km × 0.67",
    });
    // Another driver's year starts fresh.
    const emp = await req(employeeCookie, "POST", "/api/expenses/mileage", {
      date: "2026-02-11",
      distance: 100,
      rateId: "CA",
    });
    expect(emp.status).toBe(201);
    expect(emp.json.data.amount).toBe("73.00");
  });

  it("uses a custom rate in its own unit and currency", async () => {
    const res = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2026-03-05",
      distance: "12.5",
      rateId: "custom",
      customRate: "0.6",
      customUnit: "km",
      customCurrency: "eur",
    });
    expect(res.json.data).toMatchObject({ unit: "km", amount: "7.50", currency_code: "EUR" });
    const bad = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2026-03-05",
      distance: "12.5",
      rateId: "custom",
      customCurrency: "EUR",
    });
    expect(bad.status).toBe(400);
  });

  it("updates and deletes the trip's expense with it", async () => {
    const trip = (
      await req(ownerCookie, "POST", "/api/expenses/mileage", {
        date: "2026-04-01",
        distance: 20,
        rateId: "US",
      })
    ).json.data;
    const upd = await req(ownerCookie, "PUT", `/api/expenses/mileage/${trip.source_id}`, {
      date: "2026-04-02",
      distance: 30,
      rateId: "US",
      purpose: "Site visit",
    });
    expect(upd.status).toBe(200);
    expect(expense(trip.expense_source_id)).toMatchObject({ amount: "21.75", date: "2026-04-02" });
    expect(events("expenses.update").some((e) => e.sourceId === trip.expense_source_id)).toBe(true);

    const del = await req(ownerCookie, "DELETE", `/api/expenses/mileage/${trip.source_id}`);
    expect(del.status).toBe(200);
    // Expenses are deleted softly (FreshBooks keeps deleted expenses restorable).
    expect(expense(trip.expense_source_id).visibility_state).toBe(1);
    expect(
      t.sqlite.prepare("SELECT 1 FROM mileage_trips WHERE source_id = ?").get(trip.source_id),
    ).toBeUndefined();
    expect(events("expenses.delete").some((e) => e.sourceId === trip.expense_source_id)).toBe(true);
  });

  it("keeps a trip whose expense is on an invoice", async () => {
    const trip = (
      await req(ownerCookie, "POST", "/api/expenses/mileage", {
        date: "2026-04-03",
        distance: 5,
        rateId: "US",
      })
    ).json.data;
    t.sqlite
      .prepare("UPDATE expenses SET status = 2, invoice_source_id = 'inv-1' WHERE source_id = ?")
      .run(trip.expense_source_id);
    const body = { date: "2026-04-03", distance: 6, rateId: "US" };
    expect(
      (await req(ownerCookie, "PUT", `/api/expenses/mileage/${trip.source_id}`, body)).status,
    ).toBe(409);
    expect(
      (await req(ownerCookie, "DELETE", `/api/expenses/mileage/${trip.source_id}`)).status,
    ).toBe(409);
  });

  it("respects the lock date", async () => {
    writeSettingsSection(t.db, "accounting", { financialLockDate: "2026-01-31" });
    try {
      const before = t.sqlite.prepare("SELECT COUNT(*) AS n FROM expenses").get();
      const res = await req(ownerCookie, "POST", "/api/expenses/mileage", {
        date: "2026-01-15",
        distance: 10,
        rateId: "US",
      });
      expect(res.status).toBe(409);
      expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM expenses").get()).toEqual(before);
      expect(
        t.sqlite.prepare("SELECT COUNT(*) AS n FROM mileage_trips WHERE date = '2026-01-15'").get(),
      ).toEqual({ n: 0 });
    } finally {
      writeSettingsSection(t.db, "accounting", { financialLockDate: "" });
    }
  });

  it("shows employees only their own trips", async () => {
    const own = (await req(employeeCookie, "GET", "/api/expenses/mileage")).json.data as Array<
      Record<string, unknown>
    >;
    expect(own.length).toBe(1);
    const ownerTrip = (
      (await req(ownerCookie, "GET", "/api/expenses/mileage")).json.data as Array<
        Record<string, any>
      >
    ).find((x) => x.driver_name !== own[0]!.driver_name)!;
    expect(
      (await req(employeeCookie, "GET", `/api/expenses/mileage/${ownerTrip.source_id}`)).status,
    ).toBe(404);
    expect(
      (
        await req(employeeCookie, "PUT", `/api/expenses/mileage/${ownerTrip.source_id}`, {
          date: "2026-03-02",
          distance: 1,
          rateId: "US",
        })
      ).status,
    ).toBe(404);
  });

  it("lets owners and admins edit the rates, which apply to new trips only", async () => {
    const rates = await req(employeeCookie, "GET", "/api/expenses/mileage/rates");
    expect(rates.status).toBe(200);
    expect(rates.json.canEdit).toBe(false);
    const edit = {
      rates: [
        {
          id: "US",
          periods: [
            { from: "2026-01-01", rate: "0.725" },
            { from: "2027-01-01", rate: "0.80" },
          ],
        },
      ],
    };
    expect((await req(employeeCookie, "PUT", "/api/expenses/mileage/rates", edit)).status).toBe(
      403,
    );
    const bad = await req(ownerCookie, "PUT", "/api/expenses/mileage/rates", {
      rates: [{ id: "US", periods: [{ from: "2027-01-01", rate: "lots" }] }],
    });
    expect(bad.status).toBe(400);
    const ok = await req(ownerCookie, "PUT", "/api/expenses/mileage/rates", {
      ...edit,
      defaultRateId: "CA",
    });
    expect(ok.status).toBe(200);
    expect(ok.json.data.defaultRateId).toBe("CA");
    const trip = await req(ownerCookie, "POST", "/api/expenses/mileage", {
      date: "2027-02-01",
      distance: 10,
      rateId: "US",
    });
    expect(trip.json.data).toMatchObject({ rate: "0.80", amount: "8.00" });
    // Earlier trips keep the amount they were saved with.
    const march = (
      (await req(ownerCookie, "GET", "/api/expenses/mileage?start=2026-03-02&end=2026-03-02")).json
        .data as Array<Record<string, unknown>>
    )[0];
    expect(march).toMatchObject({ amount: "29.00" });
  });

  it("previews a trip without saving it", async () => {
    const n = t.sqlite.prepare("SELECT COUNT(*) AS n FROM mileage_trips").get();
    const res = await req(ownerCookie, "POST", "/api/expenses/mileage/preview", {
      date: "2026-08-01",
      distance: 100,
      rateId: "UK",
    });
    expect(res.json.data).toMatchObject({ amount: "55.00", currency: "GBP", unit: "mi" });
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM mileage_trips").get()).toEqual(n);
  });

  it("has a Mileage report", async () => {
    const res = await req(
      ownerCookie,
      "GET",
      "/api/reports/mileage?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    expect(res.status).toBe(200);
    expect(res.json.title).toBe("Mileage Report");
    const total = res.json.rows.at(-1);
    expect(total.kind).toBe("total");
    // 29.00 + 7.60 + 3.63 (the invoiced trip, 5 mi × 0.725): the deleted trip is gone.
    expect(total.cells.at(-1)).toBe(40.23);
    expect(total.cells).toContain("55 mi");
  });
});

describe("expense bulk edit", () => {
  const make = async (cookie: string, body: Record<string, unknown>) =>
    (await req(cookie, "POST", "/api/expenses", { amount: "110.00", date: "2026-05-01", ...body }))
      .json.data.sourceId as string;

  it("changes the merchant, client and project, and taxes of many expenses at once", async () => {
    const a = await make(ownerCookie, { vendor: "Paper Co" });
    const b = await make(ownerCookie, { vendor: "Ink Co" });
    const project = (
      await req(ownerCookie, "POST", "/api/resources/projects", {
        title: "Website",
        clientSourceId: clientId,
      })
    ).json.data.sourceId;

    const merchant = await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
      sourceIds: [a, b],
      changes: { vendor: "Office Depot" },
    });
    expect(merchant.json).toMatchObject({ ok: true, updated: 2 });
    expect([expense(a).vendor, expense(b).vendor]).toEqual(["Office Depot", "Office Depot"]);
    expect(
      events("expenses.update").filter((e) => e.bulk && [a, b].includes(e.sourceId)),
    ).toHaveLength(2);

    await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
      sourceIds: [a, b],
      changes: { clientSourceId: clientId, projectSourceId: project },
    });
    expect(expense(a)).toMatchObject({ client_source_id: clientId, project_source_id: project });

    const taxed = await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
      sourceIds: [a, b],
      changes: { taxName1: "GST", taxPercent1: "10" },
    });
    expect(taxed.status).toBe(200);
    // The amount paid stays; the tax is backed out of it.
    expect(expense(a).amount).toBe("110.00");
    const tax = t.sqlite
      .prepare(
        "SELECT tax_name, tax_amount FROM expense_taxes WHERE expense_source_id = ? AND slot = 1",
      )
      .get(a);
    expect(tax).toEqual({ tax_name: "GST", tax_amount: "10.00" });

    await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
      sourceIds: [a],
      changes: { taxName1: null, vendor: null },
    });
    expect(
      t.sqlite
        .prepare(
          "SELECT COALESCE(SUM(tax_amount), 0) AS s FROM expense_taxes WHERE expense_source_id = ?",
        )
        .get(a),
    ).toEqual({ s: 0 });
    expect(expense(a).vendor).toBeNull();
  });

  it("is all or nothing, and keeps the rules of single edits", async () => {
    const ok = await make(ownerCookie, { vendor: "Paper Co" });
    const invoiced = await make(ownerCookie, { vendor: "Ink Co" });
    t.sqlite
      .prepare("UPDATE expenses SET status = 2, invoice_source_id = 'inv-2' WHERE source_id = ?")
      .run(invoiced);
    const res = await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
      sourceIds: [ok, invoiced],
      changes: { clientSourceId: clientId },
    });
    expect(res.status).toBe(409);
    expect(expense(ok).client_source_id).toBeNull();

    // Up to 50 at a time, and at least one change.
    const many = Array.from({ length: 51 }, (_, i) => String(i));
    expect(
      (
        await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
          sourceIds: many,
          changes: { billable: true },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
          sourceIds: [ok],
          changes: {},
        })
      ).status,
    ).toBe(400);

    // Lock date.
    const old = await make(ownerCookie, { vendor: "Old", date: "2026-01-10" });
    writeSettingsSection(t.db, "accounting", { financialLockDate: "2026-01-31" });
    try {
      const locked = await req(ownerCookie, "POST", "/api/expenses/bulk-update", {
        sourceIds: [ok, old],
        changes: { vendor: "Changed" },
      });
      expect(locked.status).toBe(409);
      expect(expense(ok).vendor).toBe("Paper Co");
    } finally {
      writeSettingsSection(t.db, "accounting", { financialLockDate: "" });
    }

    // An employee can't touch someone else's expense.
    const mine = await make(employeeCookie, { vendor: "Mine" });
    const scoped = await req(employeeCookie, "POST", "/api/expenses/bulk-update", {
      sourceIds: [mine, ok],
      changes: { vendor: "Changed" },
    });
    expect(scoped.status).toBe(404);
    expect(expense(mine).vendor).toBe("Mine");
    expect(
      (
        await req(employeeCookie, "POST", "/api/expenses/bulk-update", {
          sourceIds: [mine],
          changes: { vendor: "Changed" },
        })
      ).status,
    ).toBe(200);
  });
});

describe("bills from a scanned bill", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const calls: Array<Record<string, any>> = [];
  afterEach(() => configureAiBinding(null));

  function fakeBinding() {
    const binding: WorkersAiBinding = {
      async run(_model, inputs) {
        calls.push(inputs as Record<string, any>);
        return {
          response: {
            vendor: "Acme Supplies",
            billNumber: "INV-2041",
            date: "2026-11-02",
            dueDate: "2026-12-02",
            total: 113,
            tax: 13,
            taxName: "HST",
            currency: "cad",
          },
        };
      },
    };
    configureAiBinding(binding);
  }

  async function upload() {
    as(ownerCookie);
    const res = await opCaller(t)("POST", "/api/files/upload", "files.upload", {
      filename: "bill.png",
      bytes: PNG,
      entityType: "bill",
      entitySourceId: null,
      relation: "attachment",
    });
    expect(res.status).toBe(201);
    return res.json.data.sourceId as string;
  }

  it("reads the vendor, bill number, dates and amounts, with receipt scanning's opt-in", async () => {
    fakeBinding();
    const fileSourceId = await upload();
    writeSettingsSection(t.db, "ai", { provider: "cloudflare" });
    const off = await req(ownerCookie, "POST", "/api/bills/scan", { fileSourceId });
    expect(off.json).toEqual({
      scanned: false,
      reason: expect.stringMatching(/Receipt scanning is off/),
    });
    expect(calls).toHaveLength(0);

    writeSettingsSection(t.db, "ai", { receiptScanning: true });
    const bills = t.sqlite.prepare("SELECT COUNT(*) AS n FROM bills").get();
    const res = await req(ownerCookie, "POST", "/api/bills/scan", { fileSourceId });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      scanned: true,
      fields: {
        vendor: "Acme Supplies",
        billNumber: "INV-2041",
        date: "2026-11-02",
        dueDate: "2026-12-02",
        total: "113.00",
        tax: "13.00",
        currency: "CAD",
      },
    });
    expect(JSON.stringify(calls[0])).toMatch(/bill or invoice number/);
    // Nothing is saved until the bill is.
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM bills").get()).toEqual(bills);
    writeSettingsSection(t.db, "ai", { provider: null, receiptScanning: false });
  });

  it("needs the Bills module", async () => {
    const res = await req(employeeCookie, "POST", "/api/bills/scan", { fileSourceId: "x" });
    expect(res.status).toBe(403);
  });
});
