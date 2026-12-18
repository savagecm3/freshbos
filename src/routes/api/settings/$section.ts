import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, ApiError, callDb, readJson } from "../../../server/rpc";

/** GET /api/settings/:section (redacted), PUT /api/settings/:section (owners and admins). */
export const Route = createFileRoute("/api/settings/$section")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "settings.getSection", { section: params.section }),
      PUT: async ({ request, params }) => {
        const body = await readJson(request);
        if (typeof body !== "object" || body === null)
          throw new ApiError(400, "Body must be an object");
        return callDb(request, "settings.updateSection", {
          section: params.section,
          body: body as Record<string, unknown>,
        });
      },
    }),
  },
});
