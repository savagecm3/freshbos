import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/integrations/webhooks/:id/test: queue a webhook.test event. */
export const Route = createFileRoute("/api/integrations/webhooks/$id/test")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => callDb(request, "webhooks.test", { id: params.id }),
    }),
  },
});
