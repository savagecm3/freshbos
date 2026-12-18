import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/auth/session → { authenticated, user, business, permissions, needsSetup, ... }. Never secrets. */
export const Route = createFileRoute("/api/auth/session")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.session"),
    }),
  },
});
