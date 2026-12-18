import { createFileRoute } from "@tanstack/react-router";
import { fileResponse } from "../../../../../server/ops/domain-http";
import { apiHandlers, callDb, callOp } from "../../../../../server/rpc";

/** GET /api/invoices/:sourceId/attachments/:fileSourceId: the file's bytes (safe headers). DELETE removes it from the invoice. */
export const Route = createFileRoute("/api/invoices/$sourceId/attachments/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        fileResponse(
          await callOp(request, "attachments.content", {
            kind: "invoice",
            sourceId: params.sourceId,
            fileSourceId: params.fileSourceId,
          }),
        ),
      DELETE: ({ request, params }) =>
        callDb(request, "attachments.delete", {
          kind: "invoice",
          sourceId: params.sourceId,
          fileSourceId: params.fileSourceId,
        }),
    }),
  },
});
