import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/checkout-links/:sourceId/share-link: the public checkout page URL (creates the unguessable token on first use). */
export const Route = createFileRoute("/api/checkout-links/$sourceId/share-link")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "public.shareLink", { kind: "checkout_link", sourceId: params.sourceId }),
    }),
  },
});
