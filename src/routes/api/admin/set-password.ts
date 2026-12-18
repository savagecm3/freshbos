import { createFileRoute } from "@tanstack/react-router";
import type { z } from "zod";
import type { AdminSetPasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/admin/set-password { identifier, password }: set a user's password when they are locked
 * out and email is not configured. Needs `Authorization: Bearer <ADMIN_SEED_TOKEN>`; 404 without a token.
 * `pnpm run auth:set-password` calls this.
 *
 * The body is validated inside the op, after the token check, so callers without the token get
 * 404/401 and never a validation error.
 */
export const Route = createFileRoute("/api/admin/set-password")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "auth.adminSetPassword",
          await readJson<z.output<typeof AdminSetPasswordInput>>(request),
        ),
    }),
  },
});
