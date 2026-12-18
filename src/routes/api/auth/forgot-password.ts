import { createFileRoute } from "@tanstack/react-router";
import { ForgotPasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/forgot-password { email }: emails a reset link. Same answer whether or not the account exists. */
export const Route = createFileRoute("/api/auth/forgot-password")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.forgotPassword", await readJson(request, ForgotPasswordInput)),
    }),
  },
});
