import { createFileRoute } from "@tanstack/react-router";
import { RefundInput } from "../../../../server/ops/payment-refunds";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

const RefundBody = RefundInput.omit({ sourceId: true });

/** GET / POST /api/payments/:sourceId/refund: refund an online (Stripe) payment. Owners and admins only. */
export const Route = createFileRoute("/api/payments/$sourceId/refund")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "payments.refundInfo", { sourceId: params.sourceId }),
      POST: async ({ request, params }) =>
        callDb(request, "payments.refund", {
          ...(await readJson(request, RefundBody)),
          sourceId: params.sourceId,
        }),
    }),
  },
});
