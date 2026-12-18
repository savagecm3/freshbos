import { createFileRoute } from "@tanstack/react-router";
import { fileResponse } from "../../../../../server/ops/domain-http";
import { apiHandlers, callDb, callOp } from "../../../../../server/rpc";

/** GET /api/projects/:sourceId/files/:fileSourceId: the file's bytes (safe headers). DELETE removes it from the project. */
export const Route = createFileRoute("/api/projects/$sourceId/files/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        fileResponse(
          await callOp(request, "attachments.content", {
            kind: "project",
            sourceId: params.sourceId,
            fileSourceId: params.fileSourceId,
          }),
        ),
      DELETE: ({ request, params }) =>
        callDb(request, "attachments.delete", {
          kind: "project",
          sourceId: params.sourceId,
          fileSourceId: params.fileSourceId,
        }),
    }),
  },
});
