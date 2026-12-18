import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag } from "../../server/ops/domain-http";
import { ExpenseWriteSchema } from "../../server/ops/domain-expenses";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/** GET /api/expenses?vendor=&category=&receipt=&q=&includeArchived= and POST /api/expenses (allowlisted fields only). */
export const Route = createFileRoute("/api/expenses")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "expenses.list", {
          vendor: query(request, "vendor"),
          category: query(request, "category"),
          receipt: query(request, "receipt"),
          q: query(request, "q"),
          includeArchived: queryFlag(request, "includeArchived"),
        }),
      POST: async ({ request }) =>
        callDb(request, "expenses.create", await readJson(request, ExpenseWriteSchema)),
    }),
  },
});
