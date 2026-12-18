import { createFileRoute } from "@tanstack/react-router";
import { StartReconciliationInput } from "../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET /api/banking/reconciliations (accounts and history) and POST (start one for a statement period). */
export const Route = createFileRoute("/api/banking/reconciliations")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "banking.reconciliations.list"),
      POST: async ({ request }) =>
        callDb(
          request,
          "banking.reconciliations.start",
          await readJson(request, StartReconciliationInput),
        ),
    }),
  },
});
