import { createFileRoute } from "@tanstack/react-router";
import { PublicCommentInput } from "../../../../../server/ops/document-comments";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** GET / POST /api/public/estimates/:token/comments: the comment thread on a shared estimate. */
export const Route = createFileRoute("/api/public/estimates/$token/comments")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "comments.publicList", { kind: "estimate", token: params.token }),
      POST: async ({ request, params }) => {
        const body = await readJson(request, PublicCommentInput.pick({ body: true }));
        return callDb(request, "comments.publicCreate", {
          kind: "estimate",
          token: params.token,
          body: body.body,
        });
      },
    }),
  },
});
