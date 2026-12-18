import { createFileRoute } from "@tanstack/react-router";
import { TaxPaymentBody } from "../../../server/ops/domain-tax-payments";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET / PATCH / DELETE /api/tax-payments/:sourceId */
export const Route = createFileRoute("/api/tax-payments/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "taxPayments.get", { sourceId: params.sourceId }),
      PATCH: async ({ request, params }) =>
        callDb(request, "taxPayments.update", {
          sourceId: params.sourceId,
          body: await readJson(request, TaxPaymentBody),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "taxPayments.delete", { sourceId: params.sourceId }),
    }),
  },
});
