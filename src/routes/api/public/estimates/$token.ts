import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/public/estimates/:token: the public estimate portal payload (minimal DTO, found by share token only). */
export const Route = createFileRoute("/api/public/estimates/$token")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "public.estimate", { token: params.token }),
    }),
  },
});
