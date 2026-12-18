import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** DELETE /api/auth/connected-apps/:grantId: disconnect an app (its tokens stop working at once). */
export const Route = createFileRoute("/api/auth/connected-apps/$grantId")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) => callDb(request, "oauth.apps.revoke", { id: params.grantId }),
    }),
  },
});
