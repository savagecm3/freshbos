import { createFileRoute } from "@tanstack/react-router";
import { UpdateReconciliationBody } from "../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET / PATCH / DELETE /api/banking/reconciliations/:sourceId (delete: in progress only). */
export const Route = createFileRoute("/api/banking/reconciliations/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.reconciliations.get", { sourceId: params.sourceId }),
      PATCH: async ({ request, params }) =>
        callDb(request, "banking.reconciliations.update", {
          sourceId: params.sourceId,
          body: await readJson(request, UpdateReconciliationBody),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "banking.reconciliations.delete", { sourceId: params.sourceId }),
    }),
  },
});
