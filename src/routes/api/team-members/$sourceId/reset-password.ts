import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/team-members/:sourceId/reset-password: email the member a password reset link. */
export const Route = createFileRoute("/api/team-members/$sourceId/reset-password")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "team.sendPasswordReset", { sourceId: params.sourceId }),
    }),
  },
});
