import { createFileRoute } from "@tanstack/react-router";
import { fileResponse } from "../../../../../server/ops/domain-http";
import { apiHandlers, callDb, callOp } from "../../../../../server/rpc";

/**
 * GET /api/bills/:sourceId/files/:fileSourceId: the document's bytes (safe headers).
 * POST attaches a document uploaded with POST /api/bills/uploads. DELETE removes it from the bill.
 */
export const Route = createFileRoute("/api/bills/$sourceId/files/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        fileResponse(
          await callOp(request, "attachments.content", {
            kind: "bill",
            sourceId: params.sourceId,
            fileSourceId: params.fileSourceId,
          }),
        ),
      POST: ({ request, params }) =>
        callDb(request, "bills.attachDocument", {
          sourceId: params.sourceId,
          fileSourceId: params.fileSourceId,
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "attachments.delete", {
          kind: "bill",
          sourceId: params.sourceId,
          fileSourceId: params.fileSourceId,
        }),
    }),
  },
});
