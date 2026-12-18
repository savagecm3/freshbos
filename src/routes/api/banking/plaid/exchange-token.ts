import { createFileRoute } from "@tanstack/react-router";
import { PlaidExchangeInput } from "../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson, UPLOAD_BODY_LIMIT } from "../../../../server/rpc";

/** POST /api/banking/plaid/exchange-token { publicToken, institutionName? } (owners and admins). */
export const Route = createFileRoute("/api/banking/plaid/exchange-token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "banking.plaidExchange",
          await readJson(request, PlaidExchangeInput, UPLOAD_BODY_LIMIT),
        ),
    }),
  },
});
