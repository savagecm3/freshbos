import { createFileRoute } from "@tanstack/react-router";
import { PortalProjectCommentInput } from "../../../../../server/ops/document-comments";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * GET / POST /api/portal/projects/:projectSourceId/comments: the discussion of a project the
 * signed-in client was invited to.
 */
export const Route = createFileRoute("/api/portal/projects/$projectSourceId/comments")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "comments.portalProjectList", {
          projectSourceId: params.projectSourceId,
        }),
      POST: async ({ request, params }) => {
        const body = await readJson(request, PortalProjectCommentInput.pick({ body: true }));
        return callDb(request, "comments.portalProjectCreate", {
          projectSourceId: params.projectSourceId,
          body: body.body,
        });
      },
    }),
  },
});
