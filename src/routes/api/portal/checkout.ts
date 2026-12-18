import { createFileRoute } from "@tanstack/react-router";
import { PortalCheckoutInput } from "../../../server/ops/client-portal-pay";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/portal/checkout { invoices: [{ token, amount? }] }: one Stripe Checkout for several invoices. */
export const Route = createFileRoute("/api/portal/checkout")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "portal.checkout", await readJson(request, PortalCheckoutInput)),
    }),
  },
});
