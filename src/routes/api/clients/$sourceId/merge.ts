import { createFileRoute } from "@tanstack/react-router";
import { MergeClientsBody } from "../../../../server/ops/client-merge";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/clients/:sourceId/merge { duplicateSourceId }: moves everything of the duplicate client
 * onto this one and deletes the duplicate. Owners and admins only.
 */
export const Route = createFileRoute("/api/clients/$sourceId/merge")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, MergeClientsBody);
        return callDb(request, "clients.merge", { ...body, sourceId: params.sourceId });
      },
    }),
  },
});
