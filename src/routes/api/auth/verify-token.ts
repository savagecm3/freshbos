import { createFileRoute } from "@tanstack/react-router";
import { ResetPasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/verify-token: older name for POST /api/auth/reset-password. */
export const Route = createFileRoute("/api/auth/verify-token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.resetPassword", await readJson(request, ResetPasswordInput)),
    }),
  },
});
