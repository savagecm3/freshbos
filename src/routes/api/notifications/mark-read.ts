import { createFileRoute } from "@tanstack/react-router";
import { MarkReadInput } from "../../../server/ops/domain-activity";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/notifications/mark-read { ids?: string[], all?: boolean } */
export const Route = createFileRoute("/api/notifications/mark-read")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "notifications.markRead", await readJson(request, MarkReadInput)),
    }),
  },
});
