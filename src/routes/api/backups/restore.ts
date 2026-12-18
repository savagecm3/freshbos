import { createFileRoute } from "@tanstack/react-router";
import { BackupRestoreInput } from "../../../server/ops/backups";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** Row batches stay well under the 32 MiB Workers RPC message limit. */
const RESTORE_BODY_LIMIT = 25 * 1024 * 1024;

/**
 * POST /api/backups/restore `{ grant, restore: { step, ... } }`: Settings → Backups loads a backup
 * file in the same steps as /api/admin/restore (start, rows, commit or abort). The grant comes from
 * POST /api/backups/authorize. A restore point is saved before `commit` replaces the data.
 */
export const Route = createFileRoute("/api/backups/restore")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "backups.restore",
          await readJson(request, BackupRestoreInput, RESTORE_BODY_LIMIT),
        ),
    }),
  },
});
