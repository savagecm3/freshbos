import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/public/invoices/:token/viewed: marks a sent invoice as viewed by the client. */
export const Route = createFileRoute("/api/public/invoices/$token/viewed")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "public.invoiceViewed", { token: params.token }),
    }),
  },
});
