import { createFileRoute } from "@tanstack/react-router";
import { PreviewTripInput } from "../../../../server/ops/domain-mileage";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/expenses/mileage/preview: what a trip would be worth (amount and how). Saves nothing. */
export const Route = createFileRoute("/api/expenses/mileage/preview")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "expenses.mileage.preview", await readJson(request, PreviewTripInput)),
    }),
  },
});
