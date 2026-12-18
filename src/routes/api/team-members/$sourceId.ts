import { createFileRoute } from "@tanstack/react-router";
import { JsonObject } from "../../../server/ops/team";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET, PUT and DELETE /api/team-members/:sourceId */
export const Route = createFileRoute("/api/team-members/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "team.get", { sourceId: params.sourceId }),
      PUT: async ({ request, params }) =>
        callDb(request, "team.update", {
          sourceId: params.sourceId,
          body: await readJson(request, JsonObject),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "team.remove", { sourceId: params.sourceId }),
    }),
  },
});
