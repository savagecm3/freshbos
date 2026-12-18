import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/portal/documents: the signed-in client's invoices, estimates, payments and credits. */
export const Route = createFileRoute("/api/portal/documents")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "portal.documents"),
    }),
  },
});
