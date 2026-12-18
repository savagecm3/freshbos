import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * POST /api/bills/uploads: a vendor's bill (multipart `file` or JSON base64; max 10 MB, PDF or
 * image) to scan with POST /api/bills/scan and attach to the bill once it's saved. Bills module.
 */
export const Route = createFileRoute("/api/bills/uploads")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        const { filename, bytes } = await readUpload(request);
        return callDb(request, "bills.uploadDocument", { filename, bytes });
      },
    }),
  },
});
