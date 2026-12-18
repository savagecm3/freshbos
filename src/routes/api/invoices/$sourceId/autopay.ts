import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * GET / POST /api/invoices/:sourceId/autopay: the invoice's automatic payment (charging, retrying,
 * declined), and Retry payment (owners and admins).
 */
export const Route = createFileRoute("/api/invoices/$sourceId/autopay")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "invoices.autoPay", { sourceId: params.sourceId }),
      POST: ({ request, params }) =>
        callDb(request, "invoices.retryAutoPay", { sourceId: params.sourceId }),
    }),
  },
});
