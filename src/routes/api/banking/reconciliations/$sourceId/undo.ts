import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/banking/reconciliations/:sourceId/undo */
export const Route = createFileRoute("/api/banking/reconciliations/$sourceId/undo")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.reconciliations.undo", { sourceId: params.sourceId }),
    }),
  },
});
