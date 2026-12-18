import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/admin/status: table row counts. Needs `Authorization: Bearer <ADMIN_SEED_TOKEN>`. */
export const Route = createFileRoute("/api/admin/status")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "admin.status"),
    }),
  },
});
