import { createFileRoute } from "@tanstack/react-router";
import { JsonObject } from "../../../../../../server/ops/domain-shared";
import { apiHandlers, callDb, readJson } from "../../../../../../server/rpc";

/** POST /api/resources/:resource/:sourceId/actions/:action (send_by_email, mark_sent, accept, ...). */
export const Route = createFileRoute("/api/resources/$resource/$sourceId/actions/$action")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "resources.action", {
          resource: params.resource,
          sourceId: params.sourceId,
          action: params.action,
          body: await readJson(request, JsonObject),
        }),
    }),
  },
});
