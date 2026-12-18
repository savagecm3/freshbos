import { createFileRoute } from "@tanstack/react-router";
import { PlaidSandboxInput } from "../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson, UPLOAD_BODY_LIMIT } from "../../../../server/rpc";

/** POST /api/banking/plaid/sandbox-connect (owners and admins; PLAID_ENV=sandbox only). */
export const Route = createFileRoute("/api/banking/plaid/sandbox-connect")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "banking.plaidSandboxConnect",
          await readJson(request, PlaidSandboxInput, UPLOAD_BODY_LIMIT),
        ),
    }),
  },
});
