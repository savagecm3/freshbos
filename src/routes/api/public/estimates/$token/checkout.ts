import { createFileRoute } from "@tanstack/react-router";
import { EstimateCheckoutInput } from "../../../../../server/ops/public";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/estimates/:token/checkout: { pay: "deposit" | "full" } — pays an accepted estimate's deposit → { url }. */
export const Route = createFileRoute("/api/public/estimates/$token/checkout")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(
          request,
          "public.estimateCheckout",
          await readJson(
            request,
            EstimateCheckoutInput.omit({ token: true }).transform((b) => ({
              ...b,
              token: params.token,
            })),
          ),
        ),
    }),
  },
});
