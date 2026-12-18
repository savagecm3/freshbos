import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/setup/status → { needsSetup, appName, setupCodeRequired } */
export const Route = createFileRoute("/api/setup/status")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "setup.status"),
    }),
  },
});
