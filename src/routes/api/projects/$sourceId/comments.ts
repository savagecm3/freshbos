import { createFileRoute } from "@tanstack/react-router";
import { StaffCommentInput } from "../../../../server/ops/document-comments";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET / POST /api/projects/:sourceId/comments: the project's discussion with the client. */
export const Route = createFileRoute("/api/projects/$sourceId/comments")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "comments.list", { kind: "project", sourceId: params.sourceId }),
      POST: async ({ request, params }) => {
        const body = await readJson(request, StaffCommentInput.pick({ body: true }));
        return callDb(request, "comments.create", {
          kind: "project",
          sourceId: params.sourceId,
          body: body.body,
        });
      },
    }),
  },
});
