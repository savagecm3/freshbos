import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/integrations/webhook-deliveries/:deliveryId/redeliver: send a logged event again. */
export const Route = createFileRoute("/api/integrations/webhook-deliveries/$deliveryId/redeliver")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "webhooks.redeliver", { id: params.deliveryId }),
    }),
  },
});
