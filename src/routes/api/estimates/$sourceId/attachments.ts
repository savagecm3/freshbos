import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/estimates/:sourceId/attachments: the files attached to the estimate. POST uploads one (multipart `file` or JSON base64; max 10 MB, PDF or image). */
export const Route = createFileRoute("/api/estimates/$sourceId/attachments")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "attachments.list", { kind: "estimate", sourceId: params.sourceId }),
      POST: async ({ request, params }) => {
        const { filename, bytes } = await readUpload(request);
        return callDb(request, "attachments.upload", {
          kind: "estimate",
          sourceId: params.sourceId,
          filename,
          bytes,
        });
      },
    }),
  },
});
