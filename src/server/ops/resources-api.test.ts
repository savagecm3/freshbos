/**
 * The generic resources API through the real route handlers (src/routes/api/resources/**):
 * input validation, unknown and blocked resources, and protected fields.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

const countRows = (app: NonNullable<typeof t>, table: string) =>
  (app.sqlite.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n;

describe("generic resources API validation", () => {
  it("rejects malformed money, dates, currencies and lines with a 400 and writes nothing", async () => {
    const t = await owner();
    const bad: Array<Record<string, unknown>> = [
      { lines: [{ name: "A", qty: "two", unitCost: 10 }] },
      { lines: [{ name: "A", qty: 1, unitCost: "1,000" }] },
      { lines: "not an array" },
      { createDate: "31/12/2024", lines: [{ name: "A", qty: 1, unitCost: 1 }] },
      { dueDate: "2024-02-31x", lines: [{ name: "A", qty: 1, unitCost: 1 }] },
      { currencyCode: "DOLLARS", lines: [{ name: "A", qty: 1, unitCost: 1 }] },
      { discountValue: "ten", lines: [{ name: "A", qty: 1, unitCost: 1 }] },
    ];
    for (const body of bad) {
      const res = await t.request("POST", "/api/resources/invoices", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.ok).toBe(false);
      expect(res.json.error).toMatch(/Invalid input/);
    }
    expect(countRows(t, "invoices")).toBe(0);
    expect(countRows(t, "invoice_lines")).toBe(0);
  });

  it("accepts numeric strings and money objects", async () => {
    const t = await owner();
    const res = await t.request("POST", "/api/resources/invoices", {
      createDate: "2024-01-15",
      currencyCode: "usd",
      lines: [{ name: "A", qty: "2", unitCost: { amount: "12.50", code: "USD" } }],
    });
    expect(res.status).toBe(201);
    expect(res.json.data.amount).toBe("25.00");
  });

  it("rejects invalid updates without changing the record", async () => {
    const t = await owner();
    const inv = (
      await t.request("POST", "/api/resources/invoices", {
        lines: [{ name: "A", qty: 1, unitCost: 10 }],
      })
    ).json.data;
    const res = await t.request("PUT", `/api/resources/invoices/${inv.sourceId}`, {
      lines: [{ name: "A", qty: 1, unitCost: "lots" }],
    });
    expect(res.status).toBe(400);
    const after = (await t.request("GET", `/api/resources/invoices/${inv.sourceId}`)).json.data;
    expect(after.amount).toBe("10.00");
  });
});

describe("generic resources API routing", () => {
  it("404s unknown resources and refuses writes to identity tables", async () => {
    const t = await owner();
    expect((await t.request("POST", "/api/resources/notAThing", { name: "x" })).status).toBe(404);
    for (const resource of ["users", "memberships", "accounts", "businessSettings", "businesses"]) {
      expect((await t.request("GET", `/api/resources/${resource}`)).status, resource).toBe(403);
      expect(
        (await t.request("POST", `/api/resources/${resource}`, { name: "x" })).status,
        resource,
      ).toBe(403);
    }
  });

  it("404s updates, deletes and actions on records that do not exist", async () => {
    const t = await owner();
    expect((await t.request("PUT", "/api/resources/invoices/12345", { notes: "x" })).status).toBe(
      404,
    );
    expect((await t.request("DELETE", "/api/resources/invoices/12345")).status).toBe(404);
    const action = await t.request("POST", "/api/resources/invoices/12345/actions/mark_sent", {});
    expect(action.status).toBe(404);
  });

  it("ignores client-supplied rawJson and ids", async () => {
    const t = await owner();
    const res = await t.request("POST", "/api/resources/invoices", {
      id: 999,
      sourceId: "999",
      rawJson: { amount: { amount: "1000000.00", code: "USD" } },
      lines: [{ name: "A", qty: 1, unitCost: 10 }],
    });
    expect(res.status).toBe(201);
    expect(res.json.data.sourceId).not.toBe("999");
    expect(res.json.data.amount).toBe("10.00");
    expect(res.json.data.rawJson.amount.amount).toBe("10.00");
  });

  it("keeps a paid invoice's balances server-computed even if the client sends them", async () => {
    const t = await owner();
    const inv = (
      await t.request("POST", "/api/resources/invoices", {
        status: "sent",
        lines: [{ name: "A", qty: 1, unitCost: 100 }],
      })
    ).json.data;
    const res = await t.request("PUT", `/api/resources/invoices/${inv.sourceId}`, {
      paidAmount: "100.00",
      outstanding: "0.00",
      paymentStatus: "paid",
    });
    expect(res.status).toBe(200);
    const after = (await t.request("GET", `/api/resources/invoices/${inv.sourceId}`)).json.data;
    expect([after.paidAmount, after.outstanding, after.paymentStatus]).toEqual([
      "0.00",
      "100.00",
      "unpaid",
    ]);
  });
});
