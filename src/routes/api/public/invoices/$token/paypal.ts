import { createFileRoute } from "@tanstack/react-router";
import { InvoicePayPalInput } from "../../../../../server/ops/paypal";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/invoices/:token/paypal: a PayPal order for the amount chosen → { url }. 501 when PayPal is off. */
export const Route = createFileRoute("/api/public/invoices/$token/paypal")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(
          request,
          "public.invoicePayPal",
          await readJson(
            request,
            InvoicePayPalInput.omit({ token: true }).transform((b) => ({
              ...b,
              token: params.token,
            })),
          ),
        ),
    }),
  },
});
