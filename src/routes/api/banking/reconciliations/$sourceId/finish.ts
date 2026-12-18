import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/banking/reconciliations/:sourceId/finish */
export const Route = createFileRoute("/api/banking/reconciliations/$sourceId/finish")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.reconciliations.finish", { sourceId: params.sourceId }),
    }),
  },
});
