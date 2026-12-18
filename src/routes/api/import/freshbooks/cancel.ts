import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** Cancels the running import. Records imported so far stay. */
export const Route = createFileRoute("/api/import/freshbooks/cancel")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "import.freshbooks.cancel"),
    }),
  },
});
