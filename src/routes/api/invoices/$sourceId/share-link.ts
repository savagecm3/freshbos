import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/invoices/:sourceId/share-link: the public invoice portal URL (creates the unguessable token on first use). */
export const Route = createFileRoute("/api/invoices/$sourceId/share-link")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "public.shareLink", { kind: "invoice", sourceId: params.sourceId }),
    }),
  },
});
