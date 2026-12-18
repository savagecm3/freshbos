import { createFileRoute } from "@tanstack/react-router";
import { readStatement } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/banking/import-statement: imports a CSV/OFX statement (multipart or JSON). */
export const Route = createFileRoute("/api/banking/import-statement")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "banking.importStatement", await readStatement(request)),
    }),
  },
});
