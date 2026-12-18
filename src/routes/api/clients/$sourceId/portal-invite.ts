import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/clients/:sourceId/portal-invite: emails the client a sign-in link to their client account. */
export const Route = createFileRoute("/api/clients/$sourceId/portal-invite")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "clients.portalInvite", { sourceId: params.sourceId }),
    }),
  },
});
