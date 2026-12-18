import { createFileRoute } from "@tanstack/react-router";
import { StartInput } from "../../../../server/ops/freshbooks-import";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** Starts an import job. It runs in the background on Durable Object alarms; poll GET /api/import/freshbooks. */
export const Route = createFileRoute("/api/import/freshbooks/start")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "import.freshbooks.start", await readJson(request, StartInput)),
    }),
  },
});
