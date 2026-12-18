import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/tax-payments/:sourceId/history: the tax payment's audited changes (#171). */
export const Route = createFileRoute("/api/tax-payments/$sourceId/history")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "taxPayments.history", { sourceId: params.sourceId }),
    }),
  },
});
