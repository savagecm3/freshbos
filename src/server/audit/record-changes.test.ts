/**
 * Field-level audit trail for financial records (#171): every change says what kind it was and
 * each accounting field's value before and after, so a record's history can be rebuilt.
 */
import { localDateTimeISO } from "../../shared/business";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { appEvents } from "../../db/schema";
import { readAudit } from "../../shared/audit-changes";
import type { RecordAudit } from "../../shared/audit-changes";
import { runReport } from "../repositories/reports";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_OWNER } from "../test-utils";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data ?? json;
}

beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

function audits(): Array<{ type: string; audit: RecordAudit }> {
  return app.db
    .select()
    .from(appEvents)
    .all()
    .map((e) => ({ type: e.type, audit: readAudit(e.payloadJson)! }))
    .filter((e) => e.audit);
}

function auditLog() {
  return runReport(app.db, "audit-log", { currency: "CAD" }).rows.map((r) => r.cells);
}

type HistoryEntry = {
  at: string;
  localAt: string;
  timeZone: string;
  action: string;
  actor: string;
  summary: string;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
};

describe("expenses", () => {
  it("records creation, edits, saves with no change, deletion and restore with values", async () => {
    const e = await api("POST", "resources/expenses", {
      vendor: "Example Supplier",
      currencyCode: "CAD",
      date: "2026-11-10",
      amount: 100,
    });
    await api("PUT", `resources/expenses/${e.sourceId}`, { amount: 100 });
    await api("PUT", `resources/expenses/${e.sourceId}`, { amount: 140, date: "2026-11-12" });
    await api("DELETE", `resources/expenses/${e.sourceId}`);
    await api("POST", `resources/expenses/${e.sourceId}/actions/undelete`, {});

    const history = (await api(
      "GET",
      `resources/expenses/${e.sourceId}/history`,
    )) as HistoryEntry[];
    expect(history.map((h) => h.action)).toEqual([
      "create",
      "update",
      "update",
      "delete",
      "restore",
    ]);
    // When, in the business's timezone (America/Vancouver in this test).
    for (const h of history) {
      expect(h.timeZone).toBe("America/Vancouver");
      expect(h.localAt).toBe(localDateTimeISO(h.at, "America/Vancouver"));
    }
    // Who did it, by name, not "System".
    expect(new Set(history.map((h) => h.actor))).toEqual(new Set(["Jane Doe"]));
    const [created, unchanged, edited, deleted, restored] = history;
    expect(created!.changes).toContainEqual({ field: "amount", from: null, to: "100.00" });
    expect(unchanged!.changes).toEqual([]);
    expect(unchanged!.summary).toBe("Saved with no changes");
    expect(edited!.changes).toEqual(
      expect.arrayContaining([
        { field: "amount", from: "100.00", to: "140.00" },
        { field: "date", from: "2026-11-10", to: "2026-11-12" },
      ]),
    );
    expect(edited!.summary).toContain("Amount: 100.00 → 140.00");
    expect(deleted!.changes).toContainEqual({ field: "visibilityState", from: 0, to: 1 });
    expect(restored!.changes).toContainEqual({ field: "visibilityState", from: 1, to: 0 });

    // Replaying the changes rebuilds every version.
    const versions: Array<Record<string, unknown>> = [];
    let state: Record<string, unknown> = {};
    for (const h of history) {
      state = Object.assign({}, state, ...h.changes.map((c) => ({ [c.field]: c.to })));
      versions.push(state);
    }
    expect(versions.map((v) => v.amount)).toEqual([
      "100.00",
      "100.00",
      "140.00",
      "140.00",
      "140.00",
    ]);

    // The Audit Log report reads the same way.
    const rows = auditLog().filter((c) => String(c[1]).startsWith("Expense #"));
    expect(rows.map((c) => c[2])).toEqual(Array(5).fill("Jane Doe"));
    expect(rows.map((c) => c[3])).toContain("Saved with no changes");
    expect(rows.some((c) => String(c[3]).includes("Amount: 100.00 → 140.00"))).toBe(true);
    expect(rows.some((c) => String(c[1]).endsWith("(Deleted)"))).toBe(true);
    expect(rows.some((c) => String(c[1]).endsWith("(Restored)"))).toBe(true);
  });

  it("records the same through /api/expenses, including tax, category and client", async () => {
    const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
    const e = await api("POST", "expenses", {
      vendor: "Example Supplier",
      date: "2026-11-10",
      amount: 105,
      taxName1: "GST",
      taxPercent1: "5",
    });
    await api("PUT", `expenses/${e.sourceId}`, {
      amount: 210,
      taxName1: "GST",
      taxPercent1: "10",
      clientSourceId: client.sourceId,
    });
    await api("DELETE", `expenses/${e.sourceId}`);
    const events = audits().filter((x) => x.audit.sourceId === String(e.sourceId));
    expect(events.map((x) => x.audit.action)).toEqual(["create", "update", "delete"]);
    const fields = (i: number) =>
      Object.fromEntries(events[i]!.audit.changes.map((c) => [c.field, c]));
    expect(fields(0)["taxes.1.taxName"]).toEqual({
      field: "taxes.1.taxName",
      from: null,
      to: "GST",
    });
    expect(fields(1).amount).toMatchObject({ from: "105.00", to: "210.00" });
    expect(fields(1)["taxes.1.taxPercent"]).toMatchObject({ from: "5", to: "10" });
    expect(fields(1).clientSourceId).toMatchObject({ from: null, to: String(client.sourceId) });
  });

  it("keeps only accounting fields, never notes or anything credential-like", async () => {
    const e = await api("POST", "resources/expenses", {
      vendor: "Example Supplier",
      date: "2026-11-10",
      amount: 10,
      notes: "api token sk_live_not_a_real_key",
    });
    await api("PUT", `resources/expenses/${e.sourceId}`, {
      notes: "password hunter2",
      amount: 12,
    });
    const stored = JSON.stringify(
      app.db
        .select()
        .from(appEvents)
        .all()
        .map((ev) => (ev.payloadJson as { audit?: unknown }).audit ?? null),
    );
    expect(stored).not.toMatch(/sk_live|hunter2|notes|rawJson|token|password|secret/i);
    expect(stored).toContain('"amount"');
  });
});

describe("other financial records", () => {
  it("an invoice records its lines, client and status", async () => {
    const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      createDate: "2026-11-01",
      currencyCode: "CAD",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    await api("PUT", `resources/invoices/${inv.sourceId}`, {
      lines: [{ name: "Work", qty: 2, unitCost: 100 }],
    });
    const history = (await api(
      "GET",
      `resources/invoices/${inv.sourceId}/history`,
    )) as HistoryEntry[];
    expect(history.map((h) => h.action)).toEqual(["create", "update"]);
    expect(history[0]!.changes).toContainEqual({
      field: "clientSourceId",
      from: null,
      to: String(client.sourceId),
    });
    expect(history[1]!.changes).toEqual(
      expect.arrayContaining([
        { field: "amount", from: "100.00", to: "200.00" },
        { field: "lines.1.amount", from: "100.00", to: "200.00" },
      ]),
    );
    expect(history[1]!.summary).toContain("Line 1 · Amount: 100.00 → 200.00");
  });

  it("a payment, bill and bill payment record their amounts and dates", async () => {
    const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: client.sourceId,
      createDate: "2026-11-01",
      currencyCode: "CAD",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const pay = await api("POST", "resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: 50,
      date: "2026-11-05",
      type: "Cash",
    });
    await api("PUT", `resources/payments/${pay.sourceId}`, { amount: 60 });
    const vendor = await api("POST", "resources/billVendors", { name: "Example Supplier" });
    const bill = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      bill_number: "B-1",
      issue_date: "2026-11-08",
      due_date: "2026-11-08",
      currencyCode: "CAD",
      status: "unpaid",
      amount: "80.00",
    });
    await api("PUT", `resources/bills/${bill.sourceId}`, { amount: "90.00" });
    const bp = await api("POST", "resources/billPayments", {
      billSourceId: bill.sourceId,
      vendorSourceId: vendor.sourceId,
      date: "2026-11-20",
      amount: "10.00",
      currencyCode: "CAD",
    });
    await api("DELETE", `resources/billPayments/${bp.sourceId}`);

    const changed = (resource: string, field: string) =>
      audits()
        .filter((x) => x.audit.resource === resource)
        .map((x) => [x.audit.action, x.audit.changes.find((c) => c.field === field)]);
    expect(changed("payments", "amount")).toEqual([
      ["create", { field: "amount", from: null, to: "50.00" }],
      ["update", { field: "amount", from: "50.00", to: "60.00" }],
    ]);
    expect(changed("bills", "amount")).toEqual([
      ["create", { field: "amount", from: null, to: "80.00" }],
      ["update", { field: "amount", from: "80.00", to: "90.00" }],
    ]);
    expect(changed("billPayments", "amount")[0]).toEqual([
      "create",
      { field: "amount", from: null, to: "10.00" },
    ]);
    expect(changed("billPayments", "amount")[1]![0]).toBe("delete");
  });

  it("a tax payment's changes are in its history", async () => {
    const tp = await api("POST", "tax-payments", {
      taxName: "GST",
      date: "2026-11-20",
      amount: "10",
    });
    await api("PATCH", `tax-payments/${tp.sourceId}`, { amount: "12.50" });
    await api("DELETE", `tax-payments/${tp.sourceId}`);
    const history = (await api("GET", `tax-payments/${tp.sourceId}/history`)) as HistoryEntry[];
    expect(history.map((h) => h.action)).toEqual(["create", "update", "delete"]);
    expect(history[1]!.changes).toEqual([{ field: "amount", from: "10.00", to: "12.50" }]);
    // A deleted record lists the values it had.
    expect(history[2]!.changes).toContainEqual({ field: "amount", from: "12.50", to: null });
    expect(history[2]!.summary).toContain("Deleted: ");
  });

  it("other record types have no change history", async () => {
    const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
    const res = await app.request("GET", `/api/resources/clients/${client.sourceId}/history`);
    expect(res.status).toBe(404);
  });
});
