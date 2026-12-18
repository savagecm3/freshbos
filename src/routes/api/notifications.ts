import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/notifications: recent activity with the signed-in user's read state. */
export const Route = createFileRoute("/api/notifications")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "notifications.list"),
    }),
  },
});
