import { createFileRoute } from "@tanstack/react-router";
import { ExpenseWriteSchema } from "../../../../server/ops/domain-expenses";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/expenses/drafts/:sourceId saves a reviewed receipt as an expense (body: the expense
 * fields, over what was read from the receipt). DELETE discards it; the file stays in Uploads.
 */
export const Route = createFileRoute("/api/expenses/drafts/$sourceId")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "expenses.drafts.save", {
          sourceId: params.sourceId,
          body: await readJson(request, ExpenseWriteSchema),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "expenses.drafts.discard", { sourceId: params.sourceId }),
    }),
  },
});
