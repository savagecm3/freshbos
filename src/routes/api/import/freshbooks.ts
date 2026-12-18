import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** Import from FreshBooks: connection, redirect URI and the latest import job. Never returns secrets. */
export const Route = createFileRoute("/api/import/freshbooks")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "import.freshbooks.status"),
    }),
  },
});
