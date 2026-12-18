import { createFileRoute } from "@tanstack/react-router";
import { JsonObject } from "../../../../server/ops/team";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

const update = async ({ request, params }: { request: Request; params: Record<string, string> }) =>
  callDb(request, "team.updatePermissions", {
    sourceId: params.sourceId!,
    body: await readJson(request, JsonObject),
  });

/** POST/PUT /api/team-members/:sourceId/permissions { role?, customPermissions?, resetToDefault? } */
export const Route = createFileRoute("/api/team-members/$sourceId/permissions")({
  server: {
    handlers: apiHandlers({ POST: update, PUT: update }),
  },
});
