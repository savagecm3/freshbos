import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/public/estimates/:token/viewed: marks a sent estimate as viewed by the client. */
export const Route = createFileRoute("/api/public/estimates/$token/viewed")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "public.estimateViewed", { token: params.token }),
    }),
  },
});
