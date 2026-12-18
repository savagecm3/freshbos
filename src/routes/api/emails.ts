import { createFileRoute } from "@tanstack/react-router";
import { query } from "../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/emails?entityType=&entitySourceId=&clientSourceId=&q=: sent emails. */
export const Route = createFileRoute("/api/emails")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "emails.list", {
          entityType: query(request, "entityType"),
          entitySourceId: query(request, "entitySourceId"),
          clientSourceId: query(request, "clientSourceId"),
          q: query(request, "q"),
        }),
    }),
  },
});
