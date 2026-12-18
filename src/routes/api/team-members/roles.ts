import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/team-members/roles: role catalogue plus module and capability keys. */
export const Route = createFileRoute("/api/team-members/roles")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "team.roles"),
    }),
  },
});
