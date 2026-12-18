import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/files: every stored file with its links. */
export const Route = createFileRoute("/api/files")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "files.list"),
    }),
  },
});
