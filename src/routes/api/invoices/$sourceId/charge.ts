import { createFileRoute } from "@tanstack/react-router";
import { ChargeInput } from "../../../../server/ops/virtual-terminal";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

const ChargeBody = ChargeInput.omit({ sourceId: true });

/**
 * GET / POST /api/invoices/:sourceId/charge: the virtual terminal (Charge card). POST makes a card
 * PaymentIntent the browser confirms with Stripe Elements. Owners and admins only.
 */
export const Route = createFileRoute("/api/invoices/$sourceId/charge")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "invoices.chargeInfo", { sourceId: params.sourceId }),
      POST: async ({ request, params }) =>
        callDb(request, "invoices.chargeCard", {
          ...(await readJson(request, ChargeBody)),
          sourceId: params.sourceId,
        }),
    }),
  },
});
