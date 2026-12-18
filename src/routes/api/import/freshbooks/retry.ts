import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** Resumes the last failed or cancelled import from where it stopped. */
export const Route = createFileRoute("/api/import/freshbooks/retry")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "import.freshbooks.retry"),
    }),
  },
});
