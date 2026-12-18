import { createFileRoute } from "@tanstack/react-router";
import { AuthorizeInput } from "../../../server/ops/backups";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/backups/authorize `{ purpose: "download" | "restore", password, code? }`: checks the
 * owner's password (and two-factor code) and returns a short-lived grant for one download or one
 * backup upload.
 */
export const Route = createFileRoute("/api/backups/authorize")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "backups.authorize", await readJson(request, AuthorizeInput)),
    }),
  },
});
