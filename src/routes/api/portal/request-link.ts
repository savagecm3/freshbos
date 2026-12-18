import { createFileRoute } from "@tanstack/react-router";
import { RequestLinkInput } from "../../../server/ops/client-portal";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/portal/request-link { email }: emails a client a one-time sign-in link. */
export const Route = createFileRoute("/api/portal/request-link")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "portal.requestLink", await readJson(request, RequestLinkInput)),
    }),
  },
});
