import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/integrations/webhooks/:id/roll-secret: give the webhook a new signing secret (answered once). */
export const Route = createFileRoute("/api/integrations/webhooks/$id/roll-secret")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => callDb(request, "webhooks.rollSecret", { id: params.id }),
    }),
  },
});
