import { createFileRoute } from "@tanstack/react-router";
import { EstimateAcceptInput } from "../../../../../server/ops/public";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/estimates/:token/accept: { signerName } — the client accepts the estimate. */
export const Route = createFileRoute("/api/public/estimates/$token/accept")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(
          request,
          "public.estimateAccept",
          await readJson(
            request,
            EstimateAcceptInput.omit({ token: true }).transform((b) => ({
              ...b,
              token: params.token,
            })),
          ),
        ),
    }),
  },
});
