import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** DELETE /api/clients/:sourceId/portal-team/:memberId: takes a client team member's portal access away. */
export const Route = createFileRoute("/api/clients/$sourceId/portal-team/$memberId")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) =>
        callDb(request, "clients.portalTeamRemove", {
          sourceId: params.sourceId,
          memberId: params.memberId,
        }),
    }),
  },
});
