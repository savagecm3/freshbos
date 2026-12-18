/**
 * Receipt scanning (/api/expenses/scan-receipt): reads an uploaded receipt and returns the fields to
 * prefill a new expense with. Nothing is saved: the member reviews the form and creates the expense.
 * When AI is off (or the receipt can't be read) it answers `{ scanned: false, reason }` with 200, so
 * the form just stays empty for manual entry. See src/server/ai/receipt-scan.ts.
 */
import { assertFileAllowed } from "./domain-files";
import { isBillDocument } from "./document-attachments";
import { z } from "zod";
import { suggestExpenseCategory } from "../ai/categorize";
import { resolveReceiptScanConfig, scanBill, scanReceipt } from "../ai/receipt-scan";
import { scopedExpensesSql } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const ScanReceiptInput = z.object({
  fileSourceId: z.string().trim().min(1).max(300),
});

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The stored file, if this member may read it: a file attached to someone else's expense is hidden
 * from employees (who only see their own expenses), like the expense itself.
 */
function scopedFile(ctx: OpContext, fileSourceId: string) {
  const row = ctx.sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(fileSourceId) as
    | Record<string, unknown>
    | undefined;
  if (!row) throw new OpError(404, "File not found");
  // Invoice/estimate attachments need that document's permissions, receipts the expense's scope.
  assertFileAllowed(ctx, fileSourceId, "read");
  const own = scopedExpensesSql(ctx, "e");
  if (own) {
    const foreign = ctx.sqlite
      .prepare(
        `SELECT 1 FROM expense_attachments ea JOIN expenses e ON e.source_id = ea.expense_source_id
         WHERE ea.file_source_id = ? AND NOT (${own.clause}) LIMIT 1`,
      )
      .get(fileSourceId, ...own.params);
    if (foreign) throw new OpError(404, "File not found");
  }
  return row;
}

/** GET-like status for the expense form: is scanning available? */
export const scanStatus = defineOp({
  access: "session",
  run: (ctx) => {
    const { config, problem } = resolveReceiptScanConfig(ctx.db);
    return {
      available: Boolean(config) && !problem,
      reason: problem,
      provider: config?.provider ?? null,
      model: config?.model ?? null,
    };
  },
});

async function loadScanFile(ctx: OpContext, fileSourceId: string) {
  const row = scopedFile(ctx, fileSourceId);
  const key = typeof row.local_path === "string" && row.local_path ? row.local_path : null;
  const obj = key ? await ctx.storage.get(key) : null;
  if (!obj) throw new OpError(404, "File content is missing from storage");
  const mediaType = String(row.media_type ?? "");
  return {
    bytes: await readAll(obj.body),
    mediaType: mediaType === "image/jpg" ? "image/jpeg" : mediaType,
    filename: String(row.original_filename ?? ""),
  };
}

/**
 * POST /api/bills/scan { fileSourceId }: reads a vendor's bill (vendor, bill number, issue and due
 * dates, total, tax, currency) to prefill New Bill. Uses receipt scanning's provider and opt-in.
 * Saves nothing. FreshBooks reads uploaded bills the same way (Bills → New Bill → Upload Bill).
 */
export const scanBillOp = defineOp({
  access: "session",
  input: ScanReceiptInput,
  run: async (ctx, { fileSourceId }) => {
    // Only documents uploaded for bills: the Bills module doesn't open receipts or other files.
    if (!isBillDocument(ctx, fileSourceId)) throw new OpError(404, "File not found");
    const file = await loadScanFile(ctx, fileSourceId);
    const result = await scanBill(ctx.db, file);
    if (!result.scanned) return { scanned: false as const, reason: result.reason };
    ctx.services.recordEvent("bills.scan", "receipt-scan", {
      userSourceId: ctx.session?.userSourceId ?? null,
      fileSourceId,
      provider: result.provider,
      model: result.model,
      readTotal: Boolean(result.fields.total),
    });
    return {
      scanned: true as const,
      fields: result.fields,
      provider: result.provider,
      model: result.model,
    };
  },
});

/** POST /api/expenses/scan-receipt { fileSourceId } */
export const scan = defineOp({
  access: "session",
  input: ScanReceiptInput,
  run: async (ctx, { fileSourceId }) => {
    const row = scopedFile(ctx, fileSourceId);
    const key = typeof row.local_path === "string" && row.local_path ? row.local_path : null;
    const obj = key ? await ctx.storage.get(key) : null;
    if (!obj) throw new OpError(404, "File content is missing from storage");
    const bytes = await readAll(obj.body);
    const mediaType = String(row.media_type ?? "");

    const result = await scanReceipt(ctx.db, {
      bytes,
      mediaType: mediaType === "image/jpg" ? "image/jpeg" : mediaType,
      filename: String(row.original_filename ?? ""),
    });
    if (!result.scanned) return { scanned: false as const, reason: result.reason };

    const f = result.fields;
    const category = await suggestExpenseCategory(ctx.db, {
      merchant: f.vendor,
      amount: f.total,
      currency: f.currency,
      date: f.date,
    });
    ctx.services.recordEvent("expenses.scanReceipt", "receipt-scan", {
      userSourceId: ctx.session?.userSourceId ?? null,
      fileSourceId,
      provider: result.provider,
      model: result.model,
      readTotal: Boolean(f.total),
    });
    return {
      scanned: true as const,
      fields: f,
      category,
      provider: result.provider,
      model: result.model,
    };
  },
});
