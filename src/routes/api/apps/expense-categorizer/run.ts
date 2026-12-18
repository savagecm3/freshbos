import { createFileRoute } from "@tanstack/react-router";
import { CategorizerRunInput } from "../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/apps/expense-categorizer/run { dryRun?, backfillTaxes? } */
export const Route = createFileRoute("/api/apps/expense-categorizer/run")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "apps.expenseCategorizer.run",
          await readJson(request, CategorizerRunInput),
        ),
    }),
  },
});
