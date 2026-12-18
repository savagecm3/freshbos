import { createFileRoute } from "@tanstack/react-router";
import { readStatement } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/banking/parse-preview: parses a CSV/OFX statement without importing it (multipart or JSON). */
export const Route = createFileRoute("/api/banking/parse-preview")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "banking.parsePreview", await readStatement(request)),
    }),
  },
});
