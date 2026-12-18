import { createFileRoute } from "@tanstack/react-router";
import { stripeWebhook } from "../../../server/ops/public-http";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/webhooks/stripe: signature-verified Stripe events; the only place online payments are recorded. */
export const Route = createFileRoute("/api/webhooks/stripe")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => stripeWebhook(request),
    }),
  },
});
