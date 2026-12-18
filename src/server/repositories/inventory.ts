/**
 * Inventory: the stock count of items that track it, kept in step with the invoices that sell them.
 *
 * FreshBooks parity ("What are items?", https://support.freshbooks.com/hc/en-us/articles/360004173612,
 * and https://www.freshbooks.com/blog/product-updates-september-2020): an item with Track Inventory on
 * has an in-stock count; invoicing the item reduces it, and adding more to an invoice than is in stock
 * shows a warning. Stock may go below zero (FreshBooks warns, it doesn't block).
 *
 * When stock moves:
 * - An invoice takes stock when it's issued: sent by email, marked sent, shared, or created or saved
 *   as sent (recurring and retainer invoices are marked sent the same way). Drafts take nothing.
 * - Editing the lines of an issued invoice takes or gives back the difference.
 * - Deleting it, or moving it back to draft, gives the stock back; restoring a deleted invoice takes
 *   it again. Archiving and payments don't change stock.
 *
 * `invoice_inventory` records what each invoice has taken from each item, so the reconcile is
 * idempotent: a re-send, a retried alarm or a repeated save never takes stock twice.
 *
 * An item tracks inventory when `items.inventory` holds a number. The low-stock threshold is kept in
 * the item's raw_json (`low_stock_threshold`, default 0): at or below 0 the item is out of stock, at
 * or below the threshold it's low on stock.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoiceInventory, invoiceLines, invoices, items } from "../../db/schema";
import { formatMinor, parseScaled } from "../../shared/money";

/** Quantities are exact to 4 decimal places (lines allow fractional quantities like 1.5 hours). */
const QTY_DECIMALS = 4;

function parseQty(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  return parseScaled(value, QTY_DECIMALS);
}

/** A quantity without trailing zeros: 10 → "10", 9.5 → "9.5". */
function formatQty(value: bigint): string {
  const text = formatMinor(value, QTY_DECIMALS);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ItemRow = typeof items.$inferSelect;

/** The item's stock count, or null when it doesn't track inventory. */
export function stockOf(item: Pick<ItemRow, "inventory">): bigint | null {
  const text = typeof item.inventory === "string" ? item.inventory.trim() : "";
  return text ? parseQty(text) : null;
}

/** Normalises an `inventory` value from a request body: null/"" stops tracking. */
export function normalizeStockInput(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const parsed = parseQty(text);
  if (parsed === null) throw new Error("Stock must be a number");
  return formatQty(parsed);
}

/** Normalises a low-stock threshold from a request body (0 when empty). */
export function normalizeThresholdInput(value: unknown): string {
  if (value === null || value === undefined || String(value).trim() === "") return "0";
  const parsed = parseQty(String(value).trim());
  if (parsed === null || parsed < 0n) throw new Error("Low-stock threshold must be 0 or more");
  return formatQty(parsed);
}

export type StockStatus = "untracked" | "in_stock" | "low_stock" | "out_of_stock";

/** Stock fields the items API adds to each item. */
export function stockFields(item: Pick<ItemRow, "inventory" | "rawJson">): {
  trackInventory: boolean;
  lowStockThreshold: string;
  stockStatus: StockStatus;
  lowStock: boolean;
} {
  const raw = isRecord(item.rawJson) ? item.rawJson : {};
  const thresholdText = raw.low_stock_threshold;
  const threshold =
    (typeof thresholdText === "string" || typeof thresholdText === "number"
      ? parseQty(thresholdText)
      : null) ?? 0n;
  const stock = stockOf(item);
  const stockStatus: StockStatus =
    stock === null
      ? "untracked"
      : stock <= 0n
        ? "out_of_stock"
        : stock <= threshold
          ? "low_stock"
          : "in_stock";
  return {
    trackInventory: stock !== null,
    lowStockThreshold: formatQty(threshold),
    stockStatus,
    lowStock: stockStatus === "low_stock" || stockStatus === "out_of_stock",
  };
}

type InvoiceRow = typeof invoices.$inferSelect;

/** Whether an invoice has gone out (sent, viewed, paid…) and isn't deleted: it holds stock. */
export function invoiceHoldsStock(inv: InvoiceRow | undefined): boolean {
  if (!inv) return false;
  if (inv.visibilityState === 1) return false;
  const statuses = [inv.status, inv.v3Status, inv.displayStatus].map((s) =>
    String(s ?? "").toLowerCase(),
  );
  if (statuses.some((s) => s === "deleted" || s === "void" || s === "voided")) return false;
  const draft = inv.displayStatus
    ? inv.displayStatus.toLowerCase() === "draft"
    : statuses[0] === "draft" || statuses[1] === "draft";
  return !draft;
}

function setStock(db: DatabaseClient, item: ItemRow, stock: bigint, nowIso: string) {
  const value = formatQty(stock);
  const raw = isRecord(item.rawJson) ? { ...item.rawJson, inventory: value } : { inventory: value };
  db.update(items)
    .set({ inventory: value, updatedAt: nowIso, rawJson: raw })
    .where(eq(items.sourceId, item.sourceId))
    .run();
}

/**
 * Brings the stock taken by one invoice in line with its current state and lines. Safe to call any
 * number of times; call it after every change to an invoice (inside the same transaction).
 */
export function syncInvoiceInventory(db: DatabaseClient, invoiceSourceId: string): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const recorded = db
    .select()
    .from(invoiceInventory)
    .where(eq(invoiceInventory.invoiceSourceId, invoiceSourceId))
    .all();

  const desired = new Map<string, bigint>();
  if (invoiceHoldsStock(inv)) {
    const lines = db
      .select({ itemSourceId: invoiceLines.itemSourceId, quantity: invoiceLines.quantity })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceSourceId, invoiceSourceId))
      .all();
    for (const line of lines) {
      if (!line.itemSourceId) continue;
      const qty = parseQty(line.quantity ?? "0") ?? 0n;
      desired.set(line.itemSourceId, (desired.get(line.itemSourceId) ?? 0n) + qty);
    }
  }
  if (desired.size === 0 && recorded.length === 0) return;

  const recordedBy = new Map(recorded.map((r) => [r.itemSourceId, parseQty(r.quantity) ?? 0n]));
  const itemIds = new Set([...desired.keys(), ...recordedBy.keys()]);
  const nowIso = new Date().toISOString();

  for (const itemSourceId of itemIds) {
    const item = db.select().from(items).where(eq(items.sourceId, itemSourceId)).get();
    const stock = item ? stockOf(item) : null;
    const before = recordedBy.get(itemSourceId) ?? 0n;
    // Untracked (or missing) items hold no stock: forget what was taken, without touching a count.
    const after = stock === null ? 0n : (desired.get(itemSourceId) ?? 0n);
    if (item && stock !== null && after !== before) {
      setStock(db, item, stock - (after - before), nowIso);
    }
    const where = and(
      eq(invoiceInventory.invoiceSourceId, invoiceSourceId),
      eq(invoiceInventory.itemSourceId, itemSourceId),
    );
    if (after === 0n) {
      if (recordedBy.has(itemSourceId)) db.delete(invoiceInventory).where(where).run();
    } else if (recordedBy.has(itemSourceId)) {
      if (after !== before) {
        db.update(invoiceInventory)
          .set({ quantity: formatQty(after), updatedAt: nowIso })
          .where(where)
          .run();
      }
    } else {
      db.insert(invoiceInventory)
        .values({ invoiceSourceId, itemSourceId, quantity: formatQty(after), updatedAt: nowIso })
        .run();
    }
  }
}

/**
 * When an item starts tracking inventory, the count entered is what's on hand now: invoices already
 * issued for it have taken their stock. Record that without changing the count, so a later edit of
 * an old invoice doesn't take its quantity again. When tracking stops, forget the records.
 */
export function baselineItemInventory(db: DatabaseClient, itemSourceId: string): void {
  db.delete(invoiceInventory).where(eq(invoiceInventory.itemSourceId, itemSourceId)).run();
  const item = db.select().from(items).where(eq(items.sourceId, itemSourceId)).get();
  if (!item || stockOf(item) === null) return;
  const lines = db
    .select({ invoiceSourceId: invoiceLines.invoiceSourceId, quantity: invoiceLines.quantity })
    .from(invoiceLines)
    .where(eq(invoiceLines.itemSourceId, itemSourceId))
    .all();
  const byInvoice = new Map<string, bigint>();
  for (const line of lines) {
    const qty = parseQty(line.quantity ?? "0") ?? 0n;
    byInvoice.set(line.invoiceSourceId, (byInvoice.get(line.invoiceSourceId) ?? 0n) + qty);
  }
  const nowIso = new Date().toISOString();
  for (const [invoiceSourceId, qty] of byInvoice) {
    if (qty === 0n) continue;
    const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
    if (!invoiceHoldsStock(inv)) continue;
    db.insert(invoiceInventory)
      .values({ invoiceSourceId, itemSourceId, quantity: formatQty(qty), updatedAt: nowIso })
      .run();
  }
}

/** Baseline for every tracked item (run once by migration 28 on existing data, and after imports). */
export function baselineAllInventory(db: DatabaseClient): void {
  for (const item of db
    .select({ sourceId: items.sourceId, inventory: items.inventory })
    .from(items)
    .all()) {
    if (stockOf(item) !== null) baselineItemInventory(db, item.sourceId);
  }
}
