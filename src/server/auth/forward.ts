/**
 * Worker side of Better Auth: serialises the request, runs it in the database Durable Object (one
 * RPC, like `callDb`) and rebuilds the response.
 */
import { databaseStub } from "../rpc";
import type { SerializedRequest } from "./handler";

const MAX_BODY = 64 * 1024;

/**
 * The Better Auth endpoints Freshbos exposes. Password sign-in goes through /api/auth/login, which
 * checks the member's status and runs Better Auth's sign-in in-process. Everything else stays
 * closed: self sign-up, account
 * management (Freshbos has its own), and the OAuth provider's client and consent administration
 * (connected apps are managed through /api/auth/connected-apps).
 */
const BETTER_AUTH_PATHS = new Set([
  "/api/auth/get-session",
  "/api/auth/two-factor/enable",
  "/api/auth/two-factor/disable",
  "/api/auth/two-factor/verify-totp",
  "/api/auth/two-factor/verify-backup-code",
  "/api/auth/two-factor/generate-backup-codes",
  "/api/auth/oauth2/authorize",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
  "/api/auth/oauth2/consent",
  "/api/auth/oauth2/continue",
  "/api/auth/oauth2/public-client",
  "/api/auth/jwks",
  "/api/auth/.well-known/oauth-authorization-server",
  "/api/auth/.well-known/openid-configuration",
]);

export function isBetterAuthPath(pathname: string): boolean {
  return BETTER_AUTH_PATHS.has(pathname);
}

export async function forwardToAuth(request: Request): Promise<Response> {
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
  if (body && body.length > MAX_BODY)
    return new Response(JSON.stringify({ error: "Request body is too large" }), { status: 413 });
  const headers: Array<[string, string]> = [];
  request.headers.forEach((value, key) => headers.push([key, value]));
  const serialized: SerializedRequest = { method: request.method, url: request.url, headers, body };
  const res = await databaseStub().auth(serialized);
  const out = new Headers();
  for (const [key, value] of res.headers) out.append(key, value);
  out.set("X-Content-Type-Options", "nosniff");
  return new Response(res.status === 204 || res.status === 304 ? null : res.body, {
    status: res.status,
    headers: out,
  });
}

/**
 * OAuth discovery at the site root (`/.well-known/oauth-protected-resource[/api/mcp]`,
 * `/.well-known/oauth-authorization-server[/api/auth]`, `/.well-known/openid-configuration`):
 * answered by Better Auth in the Durable Object. Null for any other path.
 */
export function handleWellKnown(request: Request): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (
    !pathname.startsWith("/.well-known/oauth-") &&
    !pathname.startsWith("/.well-known/openid-configuration")
  )
    return null;
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS")
    return Promise.resolve(new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } }));
  return forwardToAuth(request);
}
