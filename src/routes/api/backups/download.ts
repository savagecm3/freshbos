import { createFileRoute } from "@tanstack/react-router";
import { backupSqlLines } from "../../../scripts/lib/backup-file";
import type { ExportApi } from "../../../scripts/lib/backup-file";
import { apiHandlers, callOp, opResponse } from "../../../server/rpc";

/** Rows per page: the export op also stops a page at about 8 MB. */
const PAGE_ROWS = 500;

/**
 * GET /api/backups/download?grant=...: the backup file (database.sql, the same as `pnpm run
 * backup` writes), streamed a page at a time so a large database never sits in memory. The grant
 * comes from POST /api/backups/authorize (a fresh password check) and starts one download.
 */
export const Route = createFileRoute("/api/backups/download")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const grant = url.searchParams.get("grant") ?? "";
        const start = await callOp(request, "backups.downloadStart", { grant });
        if (!start.ok) return opResponse(start);
        const listing = start.data;
        const api: ExportApi = {
          list: async () => listing,
          page: async (table, afterRowid) => {
            const page = await callOp(request, "backups.downloadPage", {
              grant,
              table,
              afterRowid,
              limit: PAGE_ROWS,
            });
            if (!page.ok) throw new Error(page.error);
            return page.data as Awaited<ReturnType<ExportApi["page"]>>;
          },
        };
        const lines = backupSqlLines(api, { source: url.origin });
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await lines.next();
              if (next.done) controller.close();
              else controller.enqueue(encoder.encode(next.value));
            } catch (err) {
              controller.error(err);
            }
          },
          async cancel() {
            await lines.return(undefined);
          },
        });
        const date = listing.exportedAt.slice(0, 10);
        return new Response(body, {
          headers: {
            "Content-Type": "application/sql; charset=utf-8",
            "Content-Disposition": `attachment; filename="freshbos-backup-${date}.sql"`,
          },
        });
      },
    }),
  },
});
