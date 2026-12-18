import { createFileRoute } from "@tanstack/react-router";
import { SetupInput } from "../../server/ops/setup";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/** POST /api/setup: first-run setup. Creates the business and the owner, and signs the owner in. */
export const Route = createFileRoute("/api/setup")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "setup.complete", await readJson(request, SetupInput)),
    }),
  },
});
