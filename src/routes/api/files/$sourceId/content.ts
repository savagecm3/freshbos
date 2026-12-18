import { createFileRoute } from "@tanstack/react-router";
import { fileResponse } from "../../../../server/ops/domain-http";
import { apiHandlers, callOp } from "../../../../server/rpc";

/** GET /api/files/:sourceId/content: the stored bytes, with safe headers (attachment unless inline-safe, nosniff, sandbox CSP). */
export const Route = createFileRoute("/api/files/$sourceId/content")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        fileResponse(await callOp(request, "files.content", { sourceId: params.sourceId })),
    }),
  },
});
