import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/banking/plaid/link-token (owners and admins). Credentials come only from the server. */
export const Route = createFileRoute("/api/banking/plaid/link-token")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "banking.plaidLinkToken"),
    }),
  },
});
