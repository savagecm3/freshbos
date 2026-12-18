import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/apps/expense-categorizer/stats */
export const Route = createFileRoute("/api/apps/expense-categorizer/stats")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "apps.expenseCategorizer.stats"),
    }),
  },
});
