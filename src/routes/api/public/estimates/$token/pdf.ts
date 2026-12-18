import { createFileRoute } from "@tanstack/react-router";
import { pdfOpResponse } from "../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../server/rpc";

/** GET /api/public/estimates/:token/pdf: the estimate as a PDF download. */
export const Route = createFileRoute("/api/public/estimates/$token/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        pdfOpResponse(await callOp(request, "public.estimatePdf", { token: params.token })),
    }),
  },
});
