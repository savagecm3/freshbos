import { createFileRoute } from "@tanstack/react-router";
import { CreateApiTokenInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET / POST /api/auth/tokens: manage the signed-in user's personal access (API / MCP) tokens. */
export const Route = createFileRoute("/api/auth/tokens")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.tokens.list"),
      POST: async ({ request }) =>
        callDb(request, "auth.tokens.create", await readJson(request, CreateApiTokenInput)),
    }),
  },
});
