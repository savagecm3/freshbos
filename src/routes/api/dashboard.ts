import { createFileRoute } from "@tanstack/react-router";
import { queryValue } from "../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/dashboard?year=&currency=: every dashboard widget in one aggregate (see summarizeDashboard). */
export const Route = createFileRoute("/api/dashboard")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const year = Number(queryValue(request, "year"));
        return callDb(request, "dashboard.summary", {
          currency: queryValue(request, "currency"),
          year: Number.isInteger(year) && year >= 1900 && year <= 9999 ? year : undefined,
        });
      },
    }),
  },
});
