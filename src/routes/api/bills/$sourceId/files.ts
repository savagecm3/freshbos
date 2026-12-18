import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/bills/:sourceId/files: the bill's documents. POST uploads one (multipart `file` or JSON base64; max 10 MB, PDF or image). */
export const Route = createFileRoute("/api/bills/$sourceId/files")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "attachments.list", { kind: "bill", sourceId: params.sourceId }),
      POST: async ({ request, params }) => {
        const { filename, bytes } = await readUpload(request);
        return callDb(request, "attachments.upload", {
          kind: "bill",
          sourceId: params.sourceId,
          filename,
          bytes,
        });
      },
    }),
  },
});
