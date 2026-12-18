import { createFileRoute } from "@tanstack/react-router";
import { BusinessProfileUpdateInput } from "../../server/ops/business";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/** GET /api/business-profile (any signed-in user), PUT (owners and admins) with a partial profile. */
export const Route = createFileRoute("/api/business-profile")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "business.getProfile"),
      PUT: async ({ request }) =>
        callDb(
          request,
          "business.updateProfile",
          await readJson(request, BusinessProfileUpdateInput),
        ),
    }),
  },
});
