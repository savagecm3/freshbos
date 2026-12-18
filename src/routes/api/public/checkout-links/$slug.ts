import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/public/checkout-links/:slug: the public checkout page payload. */
export const Route = createFileRoute("/api/public/checkout-links/$slug")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "public.checkoutLink", { slug: params.slug }),
    }),
  },
});
