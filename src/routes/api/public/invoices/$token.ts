import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/public/invoices/:token: the public invoice portal payload (minimal DTO, found by share token only). */
export const Route = createFileRoute("/api/public/invoices/$token")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "public.invoice", { token: params.token }),
    }),
  },
});
