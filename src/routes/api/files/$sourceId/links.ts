import { createFileRoute } from "@tanstack/react-router";
import { JsonObject } from "../../../../server/ops/domain-shared";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/files/:sourceId/links { entityType, entitySourceId, relation? }: links an existing upload to another record. */
export const Route = createFileRoute("/api/files/$sourceId/links")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "files.link", {
          ...(await readJson(request, JsonObject)),
          sourceId: params.sourceId,
        }),
    }),
  },
});
