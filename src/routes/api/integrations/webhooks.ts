import { createFileRoute } from "@tanstack/react-router";
import { CreateWebhookInput } from "../../../server/ops/webhooks";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET / POST /api/integrations/webhooks: Settings → Webhooks (owners and admins). */
export const Route = createFileRoute("/api/integrations/webhooks")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "webhooks.list"),
      POST: async ({ request }) =>
        callDb(request, "webhooks.create", await readJson(request, CreateWebhookInput)),
    }),
  },
});
