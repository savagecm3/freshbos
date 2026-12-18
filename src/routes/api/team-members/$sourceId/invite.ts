import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/team-members/:sourceId/invite: send a new invite link. */
export const Route = createFileRoute("/api/team-members/$sourceId/invite")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => callDb(request, "team.invite", { sourceId: params.sourceId }),
    }),
  },
});
