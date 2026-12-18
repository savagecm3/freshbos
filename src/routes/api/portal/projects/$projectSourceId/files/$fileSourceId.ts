import { createFileRoute } from "@tanstack/react-router";
import { attachmentOpResponse } from "../../../../../../server/ops/public-http";
import { apiHandlers, callDb, callOp } from "../../../../../../server/rpc";

/** GET /api/portal/projects/:projectSourceId/files/:fileSourceId: a file of a project the signed-in client was invited to. DELETE removes a file they shared. */
export const Route = createFileRoute("/api/portal/projects/$projectSourceId/files/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        attachmentOpResponse(
          await callOp(request, "portal.projectFile", {
            projectSourceId: params.projectSourceId,
            fileSourceId: params.fileSourceId,
          }),
        ),
      DELETE: ({ request, params }) =>
        callDb(request, "portal.projectFileDelete", {
          projectSourceId: params.projectSourceId,
          fileSourceId: params.fileSourceId,
        }),
    }),
  },
});
