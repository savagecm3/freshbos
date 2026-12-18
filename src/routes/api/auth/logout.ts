import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/auth/logout: revokes the session and clears the cookie. */
export const Route = createFileRoute("/api/auth/logout")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "auth.logout"),
    }),
  },
});
