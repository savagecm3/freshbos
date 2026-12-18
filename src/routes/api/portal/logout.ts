import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/portal/logout: ends the client portal session. */
export const Route = createFileRoute("/api/portal/logout")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "portal.logout"),
    }),
  },
});
