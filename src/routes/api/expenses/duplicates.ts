import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/expenses/duplicates: possible duplicate expenses, grouped. */
export const Route = createFileRoute("/api/expenses/duplicates")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "expenses.duplicates"),
    }),
  },
});
