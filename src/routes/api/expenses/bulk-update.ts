import { createFileRoute } from "@tanstack/react-router";
import { BulkUpdateExpensesInput } from "../../../server/ops/domain-expenses";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/expenses/bulk-update { sourceIds, changes }: change the vendor, category, client and
 * project, billable status or taxes of up to 50 expenses at once. All or nothing.
 */
export const Route = createFileRoute("/api/expenses/bulk-update")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "expenses.bulkUpdate", await readJson(request, BulkUpdateExpensesInput)),
    }),
  },
});
