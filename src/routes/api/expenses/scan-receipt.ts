import { createFileRoute } from "@tanstack/react-router";
import { ScanReceiptInput } from "../../../server/ops/domain-receipts";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET /api/expenses/scan-receipt: whether receipt scanning is available (and why not).
 * POST /api/expenses/scan-receipt { fileSourceId }: read an uploaded receipt's merchant, date,
 * total, tax and currency. Saves nothing.
 */
export const Route = createFileRoute("/api/expenses/scan-receipt")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "expenses.scanReceiptStatus"),
      POST: async ({ request }) =>
        callDb(request, "expenses.scanReceipt", await readJson(request, ScanReceiptInput)),
    }),
  },
});
