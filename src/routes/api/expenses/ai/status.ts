import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/expenses/ai/status: AI categorization settings state, counts and the last error. */
export const Route = createFileRoute("/api/expenses/ai/status")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "expenses.ai.status"),
    }),
  },
});
