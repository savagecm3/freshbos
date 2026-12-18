import { createFileRoute } from "@tanstack/react-router";
import { UpdateRatesInput } from "../../../../server/ops/domain-mileage";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET /api/expenses/mileage/rates and PUT (owners and admins): the CRA, HMRC and IRS rate tables. */
export const Route = createFileRoute("/api/expenses/mileage/rates")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "expenses.mileage.rates"),
      PUT: async ({ request }) =>
        callDb(request, "expenses.mileage.updateRates", await readJson(request, UpdateRatesInput)),
    }),
  },
});
