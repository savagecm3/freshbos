import { createFileRoute } from "@tanstack/react-router";
import { SelectBusinessInput } from "../../../../server/ops/freshbooks-import";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** Chooses which FreshBooks business to import. */
export const Route = createFileRoute("/api/import/freshbooks/business")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "import.freshbooks.selectBusiness",
          await readJson(request, SelectBusinessInput),
        ),
    }),
  },
});
