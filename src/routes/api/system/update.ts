import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/system/update: the running version and whether a newer release is out (owners/admins). */
export const Route = createFileRoute("/api/system/update")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "system.updateCheck"),
    }),
  },
});
