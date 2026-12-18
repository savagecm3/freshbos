import { createFileRoute } from "@tanstack/react-router";
import { UpdateWebhookInput } from "../../../../server/ops/webhooks";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

const UpdateBody = UpdateWebhookInput.omit({ id: true });

/** PUT / DELETE /api/integrations/webhooks/:id: change or delete a webhook. */
export const Route = createFileRoute("/api/integrations/webhooks/$id")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) =>
        callDb(request, "webhooks.update", {
          ...(await readJson(request, UpdateBody)),
          id: params.id,
        }),
      DELETE: ({ request, params }) => callDb(request, "webhooks.delete", { id: params.id }),
    }),
  },
});
