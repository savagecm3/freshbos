import { createFileRoute } from "@tanstack/react-router";
import { RestoreInput } from "../../../server/ops/admin-restore";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** Row batches stay well under the 32 MiB Workers RPC message limit. */
const RESTORE_BODY_LIMIT = 25 * 1024 * 1024;

/**
 * POST /api/admin/restore: loads a backup in steps (`pnpm run restore`). Body `{ step: "start",
 * tables }`, then `{ step: "rows", restoreId, table, rows }` batches, then `{ step: "commit",
 * restoreId }` (or `{ step: "abort" }`). The live data is replaced only by `commit`, in one
 * transaction. See src/server/ops/admin-restore.ts. Needs the ADMIN_SEED_TOKEN bearer token.
 */
export const Route = createFileRoute("/api/admin/restore")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "admin.restore", await readJson(request, RestoreInput, RESTORE_BODY_LIMIT)),
    }),
  },
});
