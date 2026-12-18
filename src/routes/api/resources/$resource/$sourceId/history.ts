import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** GET /api/resources/:resource/:sourceId/history: the record's audited changes (#171). */
export const Route = createFileRoute("/api/resources/$resource/$sourceId/history")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "resources.history", {
          resource: params.resource,
          sourceId: params.sourceId,
        }),
    }),
  },
});
