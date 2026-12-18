import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/portal/projects/:projectSourceId/files: an invited client shares a file on the project (multipart `file`; max 10 MB, PDF or image). */
export const Route = createFileRoute("/api/portal/projects/$projectSourceId/files")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const { filename, bytes } = await readUpload(request);
        return callDb(request, "portal.projectFileUpload", {
          projectSourceId: params.projectSourceId,
          filename,
          bytes,
        });
      },
    }),
  },
});
