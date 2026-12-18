import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/**
 * Catch-all for /api/* paths without a route file: a JSON error (with the usual API headers)
 * instead of the HTML app shell. Like every private path it needs a session (401 without one);
 * signed in, the answer is 404. Any route file for a path wins over this splat.
 */
const notFound = ({ request }: { request: Request }) => callDb(request, "system.notFound");

export const Route = createFileRoute("/api/$")({
  server: {
    handlers: apiHandlers({
      GET: notFound,
      POST: notFound,
      PUT: notFound,
      PATCH: notFound,
      DELETE: notFound,
    }),
  },
});
