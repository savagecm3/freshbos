import { createFileRoute } from "@tanstack/react-router";
import { SimpleFinConnectInput } from "../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson, UPLOAD_BODY_LIMIT } from "../../../../server/rpc";

/** POST /api/banking/simplefin/connect { setupToken | accessUrl } (owners and admins). */
export const Route = createFileRoute("/api/banking/simplefin/connect")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "banking.simplefinConnect",
          await readJson(request, SimpleFinConnectInput, UPLOAD_BODY_LIMIT),
        ),
    }),
  },
});
