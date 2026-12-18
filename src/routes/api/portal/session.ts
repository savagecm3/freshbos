import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/portal/session: the signed-in client (client portal cookie only). */
export const Route = createFileRoute("/api/portal/session")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "portal.session"),
    }),
  },
});
