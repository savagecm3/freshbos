import { createFileRoute } from "@tanstack/react-router";
import { imageOpResponse } from "../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../server/rpc";

/** GET /api/public/logo: the business logo for the public portal and checkout pages. */
export const Route = createFileRoute("/api/public/logo")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => imageOpResponse(await callOp(request, "public.logo")),
    }),
  },
});
