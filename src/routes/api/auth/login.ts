import { createFileRoute } from "@tanstack/react-router";
import { LoginInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/login { identifier, password }: sets the session cookie and returns the session. */
export const Route = createFileRoute("/api/auth/login")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.login", await readJson(request, LoginInput)),
    }),
  },
});
