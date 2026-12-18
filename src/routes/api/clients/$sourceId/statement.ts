import { createFileRoute } from "@tanstack/react-router";
import {
  documentResponse,
  query,
  queryFlag,
  wantsBinaryPdf,
} from "../../../../server/ops/domain-http";
import { apiHandlers, callOp } from "../../../../server/rpc";

/** GET /api/clients/:sourceId/statement?start=&end=: printable account statement, or a PDF (?download=1 / ?format=pdf). */
export const Route = createFileRoute("/api/clients/$sourceId/statement")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        documentResponse(
          await callOp(request, "documents.clientStatement", {
            sourceId: params.sourceId,
            binary: wantsBinaryPdf(request),
            print: queryFlag(request, "print"),
            start: query(request, "start"),
            end: query(request, "end"),
          }),
        ),
    }),
  },
});
