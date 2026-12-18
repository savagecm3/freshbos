import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** DELETE /api/auth/tokens/:tokenId: revoke a personal access token. */
export const Route = createFileRoute("/api/auth/tokens/$tokenId")({
  server: {
    handlers: apiHandlers({
      DELETE: ({ request, params }) =>
        callDb(request, "auth.tokens.revoke", { id: params.tokenId }),
    }),
  },
});
