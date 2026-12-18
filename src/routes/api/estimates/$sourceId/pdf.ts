import { createFileRoute } from "@tanstack/react-router";
import { documentResponse, queryFlag, wantsBinaryPdf } from "../../../../server/ops/domain-http";
import { apiHandlers, callOp } from "../../../../server/rpc";

/** GET /api/estimates/:sourceId/pdf: printable HTML (?print=1 opens the print dialog), or a PDF download with ?download=1, ?format=pdf or Accept: application/pdf. */
export const Route = createFileRoute("/api/estimates/$sourceId/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        documentResponse(
          await callOp(request, "documents.estimate", {
            sourceId: params.sourceId,
            binary: wantsBinaryPdf(request),
            print: queryFlag(request, "print"),
          }),
        ),
    }),
  },
});
