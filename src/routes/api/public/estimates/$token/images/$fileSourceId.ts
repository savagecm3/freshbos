import { createFileRoute } from "@tanstack/react-router";
import { attachmentOpResponse } from "../../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../../server/rpc";

/** GET /api/public/estimates/:token/images/:fileSourceId: an image in the proposal's sections. Only reachable with the share token, and only for images the sections show. */
export const Route = createFileRoute("/api/public/estimates/$token/images/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        attachmentOpResponse(
          await callOp(request, "public.estimateImage", {
            token: params.token,
            fileSourceId: params.fileSourceId,
          }),
        ),
    }),
  },
});
