import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** Disconnects FreshBooks: deletes the stored client secret and tokens. Imported records stay. */
export const Route = createFileRoute("/api/import/freshbooks/disconnect")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "import.freshbooks.disconnect"),
    }),
  },
});
