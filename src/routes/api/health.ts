import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "system.health"),
    }),
  },
});
