import { createFileRoute } from "@tanstack/react-router";
import { PayPalCaptureInput } from "../../../../../server/ops/paypal";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/invoices/:token/paypal-capture: the client is back from PayPal; captures the order. */
export const Route = createFileRoute("/api/public/invoices/$token/paypal-capture")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(
          request,
          "public.invoicePayPalCapture",
          await readJson(
            request,
            PayPalCaptureInput.omit({ token: true }).transform((b) => ({
              ...b,
              token: params.token,
            })),
          ),
        ),
    }),
  },
});
