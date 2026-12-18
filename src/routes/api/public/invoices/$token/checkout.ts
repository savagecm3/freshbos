import { createFileRoute } from "@tanstack/react-router";
import { InvoiceCheckoutInput } from "../../../../../server/ops/public";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/invoices/:token/checkout: starts a Stripe Checkout session → { url }. 501 when Stripe isn't configured. */
export const Route = createFileRoute("/api/public/invoices/$token/checkout")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(
          request,
          "public.invoiceCheckout",
          await readJson(
            request,
            InvoiceCheckoutInput.omit({ token: true }).transform((b) => ({
              ...b,
              token: params.token,
            })),
          ),
        ),
    }),
  },
});
