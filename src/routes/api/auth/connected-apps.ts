import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/auth/connected-apps: the signed-in member's OAuth-connected MCP apps. */
export const Route = createFileRoute("/api/auth/connected-apps")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "oauth.apps.list"),
    }),
  },
});
