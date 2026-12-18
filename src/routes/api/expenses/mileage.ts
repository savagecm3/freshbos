import { createFileRoute } from "@tanstack/react-router";
import { query } from "../../../server/ops/domain-http";
import { TripWriteSchema } from "../../../server/ops/domain-mileage";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET /api/expenses/mileage?start=&end= (trips) and POST /api/expenses/mileage (log a trip and its expense). */
export const Route = createFileRoute("/api/expenses/mileage")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "expenses.mileage.list", {
          start: query(request, "start"),
          end: query(request, "end"),
        }),
      POST: async ({ request }) =>
        callDb(request, "expenses.mileage.create", await readJson(request, TripWriteSchema)),
    }),
  },
});
