import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/banking/transactions/:transactionId/unmatch: back to unmatched (the record is kept). */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/unmatch")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.transactions.unmatch", { transactionId: params.transactionId }),
    }),
  },
});
