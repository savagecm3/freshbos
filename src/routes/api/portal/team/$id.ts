import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** DELETE /api/portal/team/:id: the account holder removes a team member from the client account. */
export const Route = createFileRoute("/api/portal/team/$id")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) => callDb(request, "portal.teamRemove", { id: params.id }),
    }),
  },
});
