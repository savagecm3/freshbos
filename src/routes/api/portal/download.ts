import { createFileRoute } from "@tanstack/react-router";
import { PortalDownloadInput } from "../../../server/ops/client-portal-download";
import { zipOpResponse } from "../../../server/ops/public-http";
import { apiHandlers, callOp, readJson } from "../../../server/rpc";

/**
 * POST /api/portal/download { invoices: [token], estimates: [token] }: the signed-in client's
 * selected invoices and estimates as one ZIP of PDFs. The PDFs are made in the Durable Object and
 * zipped here in the Worker.
 */
export const Route = createFileRoute("/api/portal/download")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        zipOpResponse(
          await callOp(request, "portal.download", await readJson(request, PortalDownloadInput)),
        ),
    }),
  },
});
