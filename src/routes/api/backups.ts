import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/backups: Settings → Backups (owners only): restore points. See src/server/ops/backups.ts. */
export const Route = createFileRoute("/api/backups")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "backups.status"),
    }),
  },
});
