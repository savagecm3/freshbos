import { createFileRoute } from "@tanstack/react-router";
import { ForgotPasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/magic-link: older name for POST /api/auth/forgot-password. */
export const Route = createFileRoute("/api/auth/magic-link")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.forgotPassword", await readJson(request, ForgotPasswordInput)),
    }),
  },
});
