import { createFileRoute } from "@tanstack/react-router";
import { ProfileUpdateInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

const update = async ({ request }: { request: Request }) =>
  callDb(request, "auth.updateProfile", await readJson(request, ProfileUpdateInput));

/** POST/PUT /api/auth/profile: the signed-in user edits their own profile (email/password need the current password). */
export const Route = createFileRoute("/api/auth/profile")({
  server: {
    handlers: apiHandlers({ POST: update, PUT: update }),
  },
});
