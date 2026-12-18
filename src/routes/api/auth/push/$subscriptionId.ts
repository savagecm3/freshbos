import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** DELETE /api/auth/push/:subscriptionId: turn push notifications off for one device. */
export const Route = createFileRoute("/api/auth/push/$subscriptionId")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) =>
        callDb(request, "auth.push.unsubscribe", { id: params.subscriptionId }),
    }),
  },
});
