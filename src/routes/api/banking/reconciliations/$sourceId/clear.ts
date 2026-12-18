import { createFileRoute } from "@tanstack/react-router";
import { ClearBody } from "../../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/banking/reconciliations/:sourceId/clear { transactionSourceIds, cleared }: tick or untick. */
export const Route = createFileRoute("/api/banking/reconciliations/$sourceId/clear")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "banking.reconciliations.clear", {
          sourceId: params.sourceId,
          body: await readJson(request, ClearBody),
        }),
    }),
  },
});
