import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** GET /api/integrations/webhooks/:id/deliveries: the webhook's delivery log, newest first. */
export const Route = createFileRoute("/api/integrations/webhooks/$id/deliveries")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "webhooks.deliveries", { id: params.id }),
    }),
  },
});
