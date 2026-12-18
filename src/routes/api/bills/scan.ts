import { createFileRoute } from "@tanstack/react-router";
import { ScanReceiptInput } from "../../../server/ops/domain-receipts";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/bills/scan { fileSourceId }: read an uploaded bill's vendor, bill number, dates, total,
 * tax and currency, with receipt scanning's provider (Settings → AI). Saves nothing.
 */
export const Route = createFileRoute("/api/bills/scan")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "bills.scan", await readJson(request, ScanReceiptInput)),
    }),
  },
});
