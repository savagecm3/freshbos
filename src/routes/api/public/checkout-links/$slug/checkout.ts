import { createFileRoute } from "@tanstack/react-router";
import { CheckoutLinkCheckoutInput } from "../../../../../server/ops/public";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/checkout-links/:slug/checkout: starts a Stripe Checkout session → { url }. 501 without Stripe. */
export const Route = createFileRoute("/api/public/checkout-links/$slug/checkout")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(
          request,
          "public.checkoutLinkCheckout",
          await readJson(
            request,
            CheckoutLinkCheckoutInput.omit({ slug: true }).transform((b) => ({
              ...b,
              slug: params.slug,
            })),
          ),
        ),
    }),
  },
});
