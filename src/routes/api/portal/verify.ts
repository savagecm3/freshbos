import { createFileRoute } from "@tanstack/react-router";
import { VerifyLinkInput } from "../../../server/ops/client-portal";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/portal/verify { token }: signs a client in from an emailed link. */
export const Route = createFileRoute("/api/portal/verify")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "portal.verify", await readJson(request, VerifyLinkInput)),
    }),
  },
});
