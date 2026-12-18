import { createFileRoute } from "@tanstack/react-router";
import { documentResponse, queryFlag, wantsBinaryPdf } from "../../../../server/ops/domain-http";
import { apiHandlers, callOp } from "../../../../server/rpc";

/** GET /api/invoices/:sourceId/pdf: printable HTML (?print=1 opens the print dialog), or a PDF download with ?download=1, ?format=pdf or Accept: application/pdf. */
export const Route = createFileRoute("/api/invoices/$sourceId/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        documentResponse(
          await callOp(request, "documents.invoice", {
            sourceId: params.sourceId,
            binary: wantsBinaryPdf(request),
            print: queryFlag(request, "print"),
          }),
        ),
    }),
  },
});
