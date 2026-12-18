import { createFileRoute } from "@tanstack/react-router";
import { attachmentOpResponse } from "../../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../../server/rpc";

/** GET /api/public/invoices/:token/attachments/:fileSourceId: one of the invoice's attachments, for the client. Only reachable with the share token. */
export const Route = createFileRoute("/api/public/invoices/$token/attachments/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        attachmentOpResponse(
          await callOp(request, "public.invoiceAttachment", {
            token: params.token,
            fileSourceId: params.fileSourceId,
          }),
        ),
    }),
  },
});
