import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb, readJson } from "../../server/rpc";
import { JsonObject } from "../../server/ops/team";

/** GET /api/team-members (list), POST /api/team-members (invite a member; 201). */
export const Route = createFileRoute("/api/team-members")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "team.list"),
      POST: async ({ request }) =>
        callDb(request, "team.create", await readJson(request, JsonObject)),
    }),
  },
});
