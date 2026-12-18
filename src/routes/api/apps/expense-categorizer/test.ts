import { createFileRoute } from "@tanstack/react-router";
import { CategorizerTestInput } from "../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/apps/expense-categorizer/test { merchant?, description?, amount?, currencyCode? } */
export const Route = createFileRoute("/api/apps/expense-categorizer/test")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "apps.expenseCategorizer.test",
          await readJson(request, CategorizerTestInput),
        ),
    }),
  },
});
