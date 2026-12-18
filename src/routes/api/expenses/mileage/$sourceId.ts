import { createFileRoute } from "@tanstack/react-router";
import { TripWriteSchema } from "../../../../server/ops/domain-mileage";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET / PUT / DELETE /api/expenses/mileage/:sourceId (a trip; PUT and DELETE also change its expense). */
export const Route = createFileRoute("/api/expenses/mileage/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "expenses.mileage.get", { sourceId: params.sourceId }),
      PUT: async ({ request, params }) =>
        callDb(request, "expenses.mileage.update", {
          sourceId: params.sourceId,
          body: await readJson(request, TripWriteSchema),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "expenses.mileage.delete", { sourceId: params.sourceId }),
    }),
  },
});
