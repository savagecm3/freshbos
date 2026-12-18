import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/businesses → { ok, data: [business], activeBusiness } */
export const Route = createFileRoute("/api/businesses")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "business.list"),
    }),
  },
});
