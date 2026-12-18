import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/estimates/:sourceId/share-link: the public estimate portal URL (creates the unguessable token on first use). */
export const Route = createFileRoute("/api/estimates/$sourceId/share-link")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "public.shareLink", { kind: "estimate", sourceId: params.sourceId }),
    }),
  },
});
