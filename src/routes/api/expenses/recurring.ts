import { createFileRoute } from "@tanstack/react-router";
import { CreateRecurringExpenseInput } from "../../../server/ops/domain-recurring-expenses";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET /api/expenses/recurring (templates in the member's scope) and POST (new recurring expense). */
export const Route = createFileRoute("/api/expenses/recurring")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "expenses.recurring.list"),
      POST: async ({ request }) =>
        callDb(
          request,
          "expenses.recurring.create",
          await readJson(request, CreateRecurringExpenseInput),
        ),
    }),
  },
});
