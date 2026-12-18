import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET / DELETE /api/portal/saved-card: the signed-in client's saved card. */
export const Route = createFileRoute("/api/portal/saved-card")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "portal.savedCard"),
      DELETE: ({ request }) => callDb(request, "portal.removeSavedCard"),
    }),
  },
});
