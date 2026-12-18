import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/clients/:sourceId/portal-team: the people the client invited to their client account. */
export const Route = createFileRoute("/api/clients/$sourceId/portal-team")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "clients.portalTeam", { sourceId: params.sourceId }),
    }),
  },
});
