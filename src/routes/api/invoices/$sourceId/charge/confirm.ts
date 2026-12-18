import { createFileRoute } from "@tanstack/react-router";
import { ChargeConfirmInput } from "../../../../../server/ops/virtual-terminal";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

const ConfirmBody = ChargeConfirmInput.omit({ sourceId: true });

/** POST /api/invoices/:sourceId/charge/confirm: records a card charged with Charge card once Stripe says it succeeded. */
export const Route = createFileRoute("/api/invoices/$sourceId/charge/confirm")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "invoices.chargeConfirm", {
          ...(await readJson(request, ConfirmBody)),
          sourceId: params.sourceId,
        }),
    }),
  },
});
