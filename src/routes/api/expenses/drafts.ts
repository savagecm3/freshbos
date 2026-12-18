import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/expenses/drafts: emailed receipts waiting for review (not yet expenses). */
export const Route = createFileRoute("/api/expenses/drafts")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "expenses.drafts.list"),
    }),
  },
});
