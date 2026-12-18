import { createFileRoute } from "@tanstack/react-router";
import { TaxPaymentBody } from "../../server/ops/domain-tax-payments";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/** GET /api/tax-payments (every sales tax payment and refund) and POST (record one). */
export const Route = createFileRoute("/api/tax-payments")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "taxPayments.list"),
      POST: async ({ request }) =>
        callDb(request, "taxPayments.create", await readJson(request, TaxPaymentBody)),
    }),
  },
});
