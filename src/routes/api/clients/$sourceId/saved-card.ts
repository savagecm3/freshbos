import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET / DELETE /api/clients/:sourceId/saved-card: the client's saved card for auto-bill (brand and last 4 only). */
export const Route = createFileRoute("/api/clients/$sourceId/saved-card")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "clients.savedCard", { sourceId: params.sourceId }),
      DELETE: ({ request, params }) =>
        callDb(request, "clients.removeSavedCard", { sourceId: params.sourceId }),
    }),
  },
});
