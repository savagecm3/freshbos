import { createFileRoute } from "@tanstack/react-router";
import { ConnectInput } from "../../../../server/ops/freshbooks-import";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** Saves the user's FreshBooks app (client id/secret, stored encrypted) and returns the OAuth authorize URL. */
export const Route = createFileRoute("/api/import/freshbooks/connect")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "import.freshbooks.connect", await readJson(request, ConnectInput)),
    }),
  },
});
