import { createFileRoute } from "@tanstack/react-router";
import { pdfOpResponse } from "../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../server/rpc";

/** GET /api/public/invoices/:token/pdf: the invoice as a PDF download. */
export const Route = createFileRoute("/api/public/invoices/$token/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        pdfOpResponse(await callOp(request, "public.invoicePdf", { token: params.token })),
    }),
  },
});
