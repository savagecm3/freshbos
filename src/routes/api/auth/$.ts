import { createFileRoute } from "@tanstack/react-router";
import { forwardToAuth, isBetterAuthPath } from "../../../server/auth/forward";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * /api/auth/* without a route file of its own. Better Auth's endpoints (sign-in, sessions,
 * two-factor, the OAuth 2.1 provider for MCP) are forwarded to the database Durable Object; any
 * other path is the usual JSON 401/404 of the /api catch-all.
 */
const handle = ({ request }: { request: Request }) =>
  isBetterAuthPath(new URL(request.url).pathname)
    ? forwardToAuth(request)
    : callDb(request, "system.notFound");

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      ...apiHandlers({ GET: handle, POST: handle, PUT: handle, PATCH: handle, DELETE: handle }),
      OPTIONS: handle,
    },
  },
});
