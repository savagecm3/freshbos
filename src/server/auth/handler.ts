/**
 * Runs Better Auth requests inside the database Durable Object. The Worker route
 * (src/routes/api/auth/$.ts) serialises the request, the Durable Object's `auth()` RPC method calls
 * `handleAuthRequest`, and the response comes back as plain data. Runtime-agnostic, so tests run it
 * against in-memory SQLite.
 */
import type { AppServices } from "../app-context";
import { randomToken } from "../security/passwords";
import { getMeta, setMeta } from "../services/auth-store";
import { originOf } from "../auth/mcp-http";
import { createFreshbosAuth } from "./better-auth";

export type SerializedRequest = {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
};

export type SerializedResponse = {
  status: number;
  headers: Array<[string, string]>;
  body: string;
};

const SECRET_KEY = "better_auth_secret";

/** Better Auth's signing/encryption secret: generated once and kept in the database. */
export function authSecret(services: Pick<AppServices, "sqlite">): string {
  const existing = getMeta(services.sqlite, SECRET_KEY);
  if (existing) return existing;
  const secret = randomToken(32);
  setMeta(services.sqlite, SECRET_KEY, secret);
  return secret;
}

type FreshbosAuth = ReturnType<typeof createFreshbosAuth>;
const instances = new WeakMap<AppServices, Map<string, FreshbosAuth>>();

/** One Better Auth instance per services object and public origin. */
export function authFor(services: AppServices, origin: string): FreshbosAuth {
  let byOrigin = instances.get(services);
  if (!byOrigin) {
    byOrigin = new Map();
    instances.set(services, byOrigin);
  }
  let auth = byOrigin.get(origin);
  if (!auth) {
    auth = createFreshbosAuth({
      db: services.db,
      sqlite: services.sqlite,
      origin,
      secret: authSecret(services),
      fetch: services.fetch,
    });
    byOrigin.set(origin, auth);
  }
  return auth;
}

/**
 * Drops the cached Better Auth instances, which hold the `better_auth_secret` they were made with.
 * Called after a restore replaces the database (and with it the secret): otherwise sign-in signs
 * with the old secret and every later request is 401 until the object restarts (#116).
 */
export function forgetAuthInstances(services: AppServices): void {
  instances.delete(services);
}

export function deserializeRequest(req: SerializedRequest): Request {
  const hasBody = req.body !== null && req.method !== "GET" && req.method !== "HEAD";
  return new Request(req.url, {
    method: req.method,
    headers: new Headers(req.headers),
    body: hasBody ? req.body : undefined,
  });
}

export async function serializeResponse(res: Response): Promise<SerializedResponse> {
  const headers: Array<[string, string]> = [];
  res.headers.forEach((value, key) => {
    if (key !== "set-cookie") headers.push([key, value]);
  });
  for (const cookie of res.headers.getSetCookie()) headers.push(["set-cookie", cookie]);
  return { status: res.status, headers, body: await res.text() };
}

/**
 * Discovery documents live at the site root. RFC 8414 puts the metadata of the issuer
 * `<origin>/api/auth` at `/.well-known/oauth-authorization-server/api/auth`; Better Auth serves it
 * under its base path, so those requests are rewritten. Protected resource metadata
 * (`/.well-known/oauth-protected-resource[/api/mcp]`) is answered by the MCP plugin as-is.
 */
function rewriteWellKnown(url: string): string {
  const parsed = new URL(url);
  const match =
    /^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/api\/auth)?\/?$/.exec(
      parsed.pathname,
    );
  if (match) parsed.pathname = `/api/auth/.well-known/${match[1]}`;
  return parsed.toString();
}

export async function handleAuthRequest(
  services: AppServices,
  req: SerializedRequest,
): Promise<SerializedResponse> {
  const request = deserializeRequest({ ...req, url: rewriteWellKnown(req.url) });
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const auth = authFor(services, originOf(request.url, forwarded));
  return serializeResponse(await auth.handler(request));
}
