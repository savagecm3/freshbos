import { createFileRoute } from "@tanstack/react-router";
import { UpdateRecurringExpenseBody } from "../../../../server/ops/domain-recurring-expenses";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET / PUT / DELETE /api/expenses/recurring/:sourceId */
export const Route = createFileRoute("/api/expenses/recurring/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "expenses.recurring.get", { sourceId: params.sourceId }),
      PUT: async ({ request, params }) =>
        callDb(request, "expenses.recurring.update", {
          sourceId: params.sourceId,
          body: await readJson(request, UpdateRecurringExpenseBody),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "expenses.recurring.delete", { sourceId: params.sourceId }),
    }),
  },
});
