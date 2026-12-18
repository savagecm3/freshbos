import { createFileRoute } from "@tanstack/react-router";
import { PortalTeamInviteInput } from "../../../server/ops/client-portal-team";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET /api/portal/team: the client's invited team. POST /api/portal/team { email, name? }: the
 * account holder invites a co-worker to the client account.
 */
export const Route = createFileRoute("/api/portal/team")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "portal.team"),
      POST: async ({ request }) =>
        callDb(request, "portal.teamInvite", await readJson(request, PortalTeamInviteInput)),
    }),
  },
});
