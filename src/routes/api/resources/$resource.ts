import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt, queryValue } from "../../../server/ops/domain-http";
import { VISIBILITY_NAMES } from "../../../server/ops/domain-resources";
import { JsonObject } from "../../../server/ops/domain-shared";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET /api/resources/:resource (filters, ?from=&to=, ?limit=&offset= pagination) and POST to create. */
export const Route = createFileRoute("/api/resources/$resource")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => {
        // A vis_state number, or a name such as ?visibilityState=all (the Clients page lists every client).
        const vis = queryValue(request, "visibilityState", "vis_state")?.toLowerCase();
        const named = VISIBILITY_NAMES.find((n) => n === vis);
        const visibilityState =
          named ?? (vis !== undefined && Number.isInteger(Number(vis)) ? Number(vis) : undefined);
        return callDb(request, "resources.list", {
          resource: params.resource,
          q: query(request, "q"),
          includeArchived: queryFlag(request, "includeArchived"),
          includeDeleted: queryFlag(request, "includeDeleted"),
          visibilityState,
          status: query(request, "status"),
          clientSourceId: query(request, "clientSourceId") ?? query(request, "clientid"),
          projectSourceId: query(request, "projectSourceId") ?? query(request, "projectid"),
          invoiceSourceId: query(request, "invoiceSourceId") ?? query(request, "invoiceid"),
          currencyCode: query(request, "currency") ?? query(request, "currencyCode"),
          from: queryValue(request, "from"),
          to: queryValue(request, "to"),
          limit: queryInt(request, "limit"),
          offset: queryInt(request, "offset"),
        });
      },
      POST: async ({ request, params }) =>
        callDb(request, "resources.create", {
          resource: params.resource,
          body: await readJson(request, JsonObject),
        }),
    }),
  },
});
