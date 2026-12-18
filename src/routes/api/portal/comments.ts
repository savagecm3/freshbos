import { createFileRoute } from "@tanstack/react-router";
import { PortalCommentInput, PortalCommentsInput } from "../../../server/ops/document-comments";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET /api/portal/comments?kind=invoice&token=... and POST /api/portal/comments { kind, token, body }:
 * the signed-in client's comment thread on one of their own invoices or estimates.
 */
export const Route = createFileRoute("/api/portal/comments")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const url = new URL(request.url);
        const parsed = PortalCommentsInput.safeParse({
          kind: url.searchParams.get("kind"),
          token: url.searchParams.get("token"),
        });
        return callDb(
          request,
          "comments.portalList",
          parsed.success ? parsed.data : { kind: "invoice", token: "-" },
        );
      },
      POST: async ({ request }) =>
        callDb(request, "comments.portalCreate", await readJson(request, PortalCommentInput)),
    }),
  },
});
