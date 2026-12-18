import { createFileRoute } from "@tanstack/react-router";
import { paypalWebhook } from "../../../server/ops/public-http";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/webhooks/paypal: PayPal events, verified with PayPal before anything is recorded. */
export const Route = createFileRoute("/api/webhooks/paypal")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => paypalWebhook(request),
    }),
  },
});
