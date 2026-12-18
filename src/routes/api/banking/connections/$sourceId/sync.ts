import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/banking/connections/:sourceId/sync (owners and admins). */
export const Route = createFileRoute("/api/banking/connections/$sourceId/sync")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => callDb(request, "banking.sync", { sourceId: params.sourceId }),
    }),
  },
});
