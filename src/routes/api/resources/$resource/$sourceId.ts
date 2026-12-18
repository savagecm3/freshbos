import { createFileRoute } from "@tanstack/react-router";
import { JsonObject } from "../../../../server/ops/domain-shared";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET / PUT / DELETE /api/resources/:resource/:sourceId */
export const Route = createFileRoute("/api/resources/$resource/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "resources.get", { resource: params.resource, sourceId: params.sourceId }),
      PUT: async ({ request, params }) =>
        callDb(request, "resources.update", {
          resource: params.resource,
          sourceId: params.sourceId,
          body: await readJson(request, JsonObject),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "resources.delete", {
          resource: params.resource,
          sourceId: params.sourceId,
        }),
    }),
  },
});
