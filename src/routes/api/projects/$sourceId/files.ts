import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/projects/:sourceId/files: the project's files. POST uploads one (multipart `file` or JSON base64; max 10 MB, PDF or image). */
export const Route = createFileRoute("/api/projects/$sourceId/files")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "attachments.list", { kind: "project", sourceId: params.sourceId }),
      POST: async ({ request, params }) => {
        const { filename, bytes } = await readUpload(request);
        return callDb(request, "attachments.upload", {
          kind: "project",
          sourceId: params.sourceId,
          filename,
          bytes,
        });
      },
    }),
  },
});
