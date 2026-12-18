import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/settings: every settings section, with secrets redacted. */
export const Route = createFileRoute("/api/settings")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "settings.getAll"),
    }),
  },
});
