import { createFileRoute } from "@tanstack/react-router";
import { ChangePasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/change-password { currentPassword, newPassword } */
export const Route = createFileRoute("/api/auth/change-password")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.changePassword", await readJson(request, ChangePasswordInput)),
    }),
  },
});
