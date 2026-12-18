import { createFileRoute } from "@tanstack/react-router";
import { ExpenseWriteSchema } from "../../../server/ops/domain-expenses";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET / PUT / DELETE /api/expenses/:sourceId */
export const Route = createFileRoute("/api/expenses/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "expenses.get", { sourceId: params.sourceId }),
      PUT: async ({ request, params }) =>
        callDb(request, "expenses.update", {
          sourceId: params.sourceId,
          body: await readJson(request, ExpenseWriteSchema),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "expenses.delete", { sourceId: params.sourceId }),
    }),
  },
});
