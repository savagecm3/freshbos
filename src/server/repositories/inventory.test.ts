/**
 * Inventory (src/server/repositories/inventory.ts), through the REST API.
 *
 * FreshBooks parity: an item with Track Inventory on has a stock count, and invoicing the item
 * reduces it (support.freshbooks.com/hc/en-us/articles/360004173612). Stock is taken when the
 * invoice is sent or marked sent and given back when it's deleted or moved back to draft.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import Database from "better-sqlite3";
import { migrateDatabase, MIGRATIONS } from "../../db/migrations";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;

beforeEach(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
});
afterEach(() => t.close());

async function newItem(body: Record<string, unknown>): Promise<string> {
  const res = await t.request("POST", "/api/resources/items", {
    name: "Widget",
    unitCostAmount: 10,
    ...body,
  });
  expect(res.status).toBe(201);
  return res.json.data.sourceId;
}

async function item(id: string) {
  return (await t.request("GET", `/api/resources/items/${id}`)).json.data as Record<string, any>;
}

const stock = async (id: string) => (await item(id)).inventory as string | null;

async function newInvoice(lines: Array<Record<string, unknown>>, extra = {}): Promise<string> {
  const res = await t.request("POST", "/api/resources/invoices", { lines, ...extra });
  expect(res.status).toBe(201);
  return res.json.data.sourceId;
}

const action = (id: string, name: string) =>
  t.request("POST", `/api/resources/invoices/${id}/actions/${name}`, {});

describe("inventory", () => {
  it("a draft takes nothing; sending takes stock once", async () => {
    const widget = await newItem({ inventory: "10" });
    const inv = await newInvoice([{ name: "Widget", itemSourceId: widget, qty: 3, unitCost: 10 }]);
    expect(await stock(widget)).toBe("10");

    expect((await action(inv, "mark_sent")).status).toBe(200);
    expect(await stock(widget)).toBe("7");
    // Marking it sent again (a re-send) doesn't take it twice.
    await action(inv, "mark_sent");
    expect(await stock(widget)).toBe("7");
  });

  it("an invoice created as sent takes stock, with fractional quantities", async () => {
    const widget = await newItem({ inventory: "5" });
    await newInvoice(
      [
        { name: "Widget", itemSourceId: widget, qty: 1.5, unitCost: 10 },
        { name: "Widget", itemSourceId: widget, qty: 1, unitCost: 10 },
      ],
      { status: "sent" },
    );
    expect(await stock(widget)).toBe("2.5");
  });

  it("editing a sent invoice's quantity takes or gives back the difference", async () => {
    const widget = await newItem({ inventory: "10" });
    const inv = await newInvoice([{ name: "Widget", itemSourceId: widget, qty: 2, unitCost: 10 }]);
    await action(inv, "mark_sent");
    expect(await stock(widget)).toBe("8");

    const put = (qty: number) =>
      t.request("PUT", `/api/resources/invoices/${inv}`, {
        lines: [{ name: "Widget", itemSourceId: widget, qty, unitCost: 10 }],
      });
    expect((await put(5)).status).toBe(200);
    expect(await stock(widget)).toBe("5");
    await put(1);
    expect(await stock(widget)).toBe("9");
  });

  it("deleting gives stock back, and restoring takes it again", async () => {
    const widget = await newItem({ inventory: "4" });
    const inv = await newInvoice([{ name: "Widget", itemSourceId: widget, qty: 4, unitCost: 10 }]);
    await action(inv, "mark_sent");
    expect(await stock(widget)).toBe("0");
    expect((await item(widget)).stockStatus).toBe("out_of_stock");

    expect((await t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    expect(await stock(widget)).toBe("4");
    await action(inv, "undelete");
    expect(await stock(widget)).toBe("0");
  });

  it("moving a sent invoice back to draft gives stock back", async () => {
    const widget = await newItem({ inventory: "6" });
    const inv = await newInvoice([{ name: "Widget", itemSourceId: widget, qty: 2, unitCost: 10 }]);
    await action(inv, "mark_sent");
    expect(await stock(widget)).toBe("4");
    await t.request("PUT", `/api/resources/invoices/${inv}`, { status: "draft" });
    expect(await stock(widget)).toBe("6");
  });

  it("leaves items that don't track inventory alone, and may go below zero", async () => {
    const service = await newItem({ name: "Consulting" });
    const widget = await newItem({ inventory: "1" });
    const inv = await newInvoice([
      { name: "Consulting", itemSourceId: service, qty: 2, unitCost: 100 },
      { name: "Widget", itemSourceId: widget, qty: 3, unitCost: 10 },
    ]);
    await action(inv, "mark_sent");
    expect(await stock(service)).toBeNull();
    expect((await item(service)).stockStatus).toBe("untracked");
    expect(await stock(widget)).toBe("-2");
  });

  it("flags low stock at or below the item's threshold", async () => {
    const widget = await newItem({ inventory: "10", lowStockThreshold: 3 });
    expect(await item(widget)).toMatchObject({
      trackInventory: true,
      lowStockThreshold: "3",
      stockStatus: "in_stock",
      lowStock: false,
    });
    const inv = await newInvoice([{ name: "Widget", itemSourceId: widget, qty: 7, unitCost: 10 }]);
    await action(inv, "mark_sent");
    expect(await item(widget)).toMatchObject({ stockStatus: "low_stock", lowStock: true });
    const list = (await t.request("GET", "/api/resources/items")).json.data as Array<any>;
    expect(list.find((i) => i.sourceId === widget)).toMatchObject({ lowStock: true });
  });

  it("turning tracking on counts stock from now: old invoices don't take it again", async () => {
    const widget = await newItem({});
    const inv = await newInvoice([{ name: "Widget", itemSourceId: widget, qty: 2, unitCost: 10 }]);
    await action(inv, "mark_sent");
    expect(
      (await t.request("PUT", `/api/resources/items/${widget}`, { inventory: 20 })).status,
    ).toBe(200);
    expect(await stock(widget)).toBe("20");
    // Editing the old invoice only moves the difference.
    await t.request("PUT", `/api/resources/invoices/${inv}`, {
      lines: [{ name: "Widget", itemSourceId: widget, qty: 3, unitCost: 10 }],
    });
    expect(await stock(widget)).toBe("19");
    // Turning it off stops tracking.
    await t.request("PUT", `/api/resources/items/${widget}`, { trackInventory: false });
    expect(await stock(widget)).toBeNull();
  });

  it("rejects a stock count that isn't a number", async () => {
    const res = await t.request("POST", "/api/resources/items", {
      name: "Widget",
      inventory: "lots",
    });
    expect(res.status).toBe(400);
  });
});

describe("migration 28", () => {
  it("records stock already taken by issued invoices, without changing counts", () => {
    const db = new Database(":memory:");
    for (const m of MIGRATIONS.filter((m) => m.id < 28)) m.up(db as never);
    db.prepare(
      "INSERT INTO items (source_id, name, inventory, raw_json) VALUES ('1', 'Widget', '5', '{}'), ('2', 'Service', NULL, '{}')",
    ).run();
    db.prepare(
      `INSERT INTO invoices (source_id, status, display_status, visibility_state, raw_json) VALUES
        ('10', 'sent', 'sent', 0, '{}'), ('11', 'draft', 'draft', 0, '{}'), ('12', 'deleted', 'sent', 1, '{}')`,
    ).run();
    db.prepare(
      `INSERT INTO invoice_lines (invoice_source_id, item_source_id, quantity, raw_json) VALUES
        ('10', '1', '1.5', '{}'), ('10', '1', '2', '{}'), ('10', '2', '1', '{}'),
        ('11', '1', '4', '{}'), ('12', '1', '4', '{}')`,
    ).run();
    MIGRATIONS.find((m) => m.id === 28)!.up(db as never);
    expect(db.prepare("SELECT * FROM invoice_inventory").all()).toEqual([
      expect.objectContaining({ invoice_source_id: "10", item_source_id: "1", quantity: "3.5" }),
    ]);
    expect(db.prepare("SELECT inventory FROM items WHERE source_id = '1'").get()).toEqual({
      inventory: "5",
    });
    // And the full migrator runs it on a fresh database.
    const fresh = new Database(":memory:");
    migrateDatabase(fresh);
    fresh.close();
    db.close();
  });
});
