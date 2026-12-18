import { createFileRoute } from "@tanstack/react-router";
import { ResetPasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET  /api/auth/reset-password?token=  → is the reset/invite link valid, and for which email?
 * POST /api/auth/reset-password { token, password } → sets the password and signs the user in.
 */
export const Route = createFileRoute("/api/auth/reset-password")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "auth.checkResetToken", {
          token: (new URL(request.url).searchParams.get("token") ?? "").slice(0, 512),
        }),
      POST: async ({ request }) =>
        callDb(request, "auth.resetPassword", await readJson(request, ResetPasswordInput)),
    }),
  },
});
