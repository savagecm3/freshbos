import { createFileRoute } from "@tanstack/react-router";
import { MatchBody } from "../../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * GET /api/banking/transactions/:transactionId/match: records it could match.
 * POST { type, sourceId? }: match it to a record, or mark it as a transfer, owner's equity or loan.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/match")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.transactions.matchCandidates", {
          transactionId: params.transactionId,
        }),
      POST: async ({ request, params }) =>
        callDb(request, "banking.transactions.match", {
          transactionId: params.transactionId,
          body: await readJson(request, MatchBody),
        }),
    }),
  },
});
