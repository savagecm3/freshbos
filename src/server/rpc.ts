/**
 * Helpers for TanStack Start server routes (src/routes/api/**). A route handler:
 *   1. is wrapped in `apiHandlers({...})` (security headers, CSRF and CORS checks, error safety net),
 *   2. reads its input (`readJson(request, Schema)`, params, search params),
 *   3. makes ONE call into the database Durable Object: `return callDb(request, "domain.op", input)`.
 *
 * See docs/api-architecture.md.
 */
import { env, exports } from "cloudflare:workers";
import type { ZodType } from "zod";
import { MAX_UPLOAD_BYTES } from "./file-storage";
import type { OpInput, OpName, OpOutput } from "./ops";
import type { OpResult, RequestMeta } from "./ops/types";
import type { RestoreCarry } from "./backups/restore-points";
import type { FreshbosDatabaseDO } from "./runtime/database-do";
import { loadRuntimeConfig } from "./runtime/env";
import { safeEqual } from "./security/passwords";

/** Default JSON body limit; uploads use `UPLOAD_BODY_LIMIT`. */
export const JSON_BODY_LIMIT = 1024 * 1024;
export const UPLOAD_BODY_LIMIT = Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 64 * 1024;

/** Throw from a route handler to answer with a JSON error. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The one database Durable Object (single tenant: one deployment = one business). */
export function databaseStub(): DurableObjectStub<FreshbosDatabaseDO> {
  const namespace = exports.FreshbosDatabaseDO;
  return namespace.get(namespace.idFromName("primary"));
}

export function requestMeta(request: Request): RequestMeta {
  return {
    method: request.method,
    url: request.url,
    cookie: request.headers.get("cookie"),
    authorization: request.headers.get("authorization"),
    userAgent: request.headers.get("user-agent"),
    forwardedProto: request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? null,
    clientIp: request.headers.get("cf-connecting-ip") ?? "unknown",
  };
}

/** Runs an op in the Durable Object and returns the raw result (for handlers that build their own Response). */
export async function callOp<K extends OpName>(
  request: Request,
  op: K,
  input?: OpInput<K>,
): Promise<OpResult<OpOutput<K>>> {
  const result = await databaseStub().call(op, input, requestMeta(request));
  return result as OpResult<OpOutput<K>>;
}

/**
 * Restarts the database object, which applies a restore set with `onNextSessionRestoreBookmark`,
 * then hands the restarted object what the restore rolled back (the restore points list) and the
 * activity log entry. Never throws: the restore happens whatever the follow-up does.
 */
export async function restartWithRestore(carry: RestoreCarry | null): Promise<void> {
  try {
    await databaseStub().restart();
  } catch {
    // Expected: ctx.abort() ends the call.
  }
  if (!carry) return;
  try {
    await databaseStub().afterRestore(carry);
  } catch (err) {
    console.error("Recording the restore on the restarted database failed", err);
  }
}

/** Turns an op result into an HTTP response: JSON data, or `{ ok: false, error, ...details }` with the op's status. */
export function opResponse(result: OpResult): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  for (const [name, value] of result.headers) headers.append(name, value);
  const body = result.ok
    ? result.data
    : { ...(result.details ?? {}), ok: false, error: result.error };
  return new Response(JSON.stringify(body ?? null), { status: result.status, headers });
}

/**
 * Runs an op in the database Durable Object (one RPC, which also validates the session cookie or
 * bearer token and checks permissions) and returns its JSON response.
 */
export async function callDb<K extends OpName>(
  request: Request,
  op: K,
  input?: OpInput<K>,
): Promise<Response> {
  return opResponse(await callOp(request, op, input));
}

export function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function errorResponse(status: number, error: string): Response {
  return jsonResponse({ ok: false, error }, { status });
}

/**
 * Reads a JSON body (an empty body reads as `{}`), enforcing a size limit, and validates it with
 * `schema` when given. Throws ApiError(413) / ApiError(400); `apiHandlers` turns those into responses.
 */
export async function readJson<T = unknown>(
  request: Request,
  schema?: ZodType<T, any>,
  maxBytes = JSON_BODY_LIMIT,
): Promise<T> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new ApiError(413, "Request body is too large");
  const text = await request.text();
  if (text.length > maxBytes) throw new ApiError(413, "Request body is too large");
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "Request body must be valid JSON");
    }
  }
  if (!schema) return body as T;
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(
      400,
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid input",
    );
  }
  return parsed.data;
}

/** Checks `Authorization: Bearer <ADMIN_SEED_TOKEN>` in the route (for admin routes that don't need the DO). */
export function requireAdminToken(request: Request): void {
  const token = loadRuntimeConfig(env).adminSeedToken;
  if (!token) throw new ApiError(404, "Not found");
  if (!safeEqual(request.headers.get("authorization") ?? "", `Bearer ${token}`))
    throw new ApiError(401, "Unauthorized");
}

// ---------------------------------------------------------------------------
// apiHandlers: the wrapper every API route uses
// ---------------------------------------------------------------------------

type HandlerCtx = { request: Request; params: Record<string, string> };
type Handler = (ctx: HandlerCtx) => Response | Promise<Response>;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];

function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

function originPolicy() {
  const { runtimeEnv } = loadRuntimeConfig(env);
  const allowed = new Set(
    [runtimeEnv.appUrl, ...runtimeEnv.allowedOrigins]
      .filter((o): o is string => Boolean(o))
      .map((o) => {
        try {
          return new URL(o).origin;
        } catch {
          return o;
        }
      }),
  );
  return {
    allowed,
    corsEnabled: runtimeEnv.allowedOrigins.length > 0,
    production: runtimeEnv.production,
  };
}

/**
 * The OAuth endpoints MCP clients call directly (token, registration, revocation). They never read
 * the session cookie, so they skip the CSRF check and allow any origin (browser-based MCP clients).
 */
const OPEN_OAUTH_PATHS = new Set([
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
]);

function isOpenOAuthPath(request: Request): boolean {
  return OPEN_OAUTH_PATHS.has(new URL(request.url).pathname);
}

/**
 * CSRF: reject cookie-authenticated mutations from other origins. Same host (any scheme, for TLS
 * proxies), APP_URL, ALLOWED_ORIGINS and, outside production, localhost count as same-origin.
 * Webhooks and bearer-token requests are exempt. Without an Origin header, Fetch Metadata decides.
 */
function csrfBlocked(request: Request, policy: ReturnType<typeof originPolicy>): boolean {
  const method = request.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  if (new URL(request.url).pathname.startsWith("/api/webhooks/")) return false;
  if (isOpenOAuthPath(request)) return false;
  if ((request.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer "))
    return false;
  const origin = request.headers.get("origin");
  if (origin === "null") return true;
  if (origin) {
    let sameHost = false;
    try {
      sameHost = new URL(origin).host === new URL(request.url).host;
    } catch {
      sameHost = false;
    }
    return !(
      sameHost ||
      policy.allowed.has(origin) ||
      (!policy.production && isLocalOrigin(origin))
    );
  }
  return request.headers.get("sec-fetch-site") === "cross-site";
}

function finalize(
  response: Response,
  request: Request,
  policy: ReturnType<typeof originPolicy>,
): Response {
  // Responses from fetch()/RPC can have immutable headers; copy before changing them.
  const res = new Response(response.body, response);
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "same-origin");
  if (!res.headers.has("Cache-Control")) res.headers.set("Cache-Control", "no-store");
  const origin = request.headers.get("origin");
  if (isOpenOAuthPath(request)) {
    res.headers.set("Access-Control-Allow-Origin", "*");
  } else if (policy.corsEnabled && origin && policy.allowed.has(origin)) {
    res.headers.set("Access-Control-Allow-Origin", origin);
    res.headers.set("Access-Control-Allow-Credentials", "true");
    res.headers.append("Vary", "Origin");
  }
  return res;
}

/**
 * Wraps a route's method handlers with the API's cross-cutting rules: security headers, no-store,
 * CSRF origin check for mutations, CORS for ALLOWED_ORIGINS (including preflight), and a safety
 * net that turns a thrown ApiError (or anything else) into a JSON error instead of an HTML page.
 *
 *   server: { handlers: apiHandlers({ GET: ({ request }) => callDb(request, "x.get") }) }
 */
export function apiHandlers(handlers: Partial<Record<Method, Handler>>) {
  const wrap =
    (handler: Handler): Handler =>
    async (ctx) => {
      const { request } = ctx;
      let policy: ReturnType<typeof originPolicy>;
      try {
        policy = originPolicy();
      } catch (err) {
        console.error(err);
        return errorResponse(500, "Server configuration error. Check the Worker logs.");
      }
      if (csrfBlocked(request, policy))
        return finalize(errorResponse(403, "Cross-origin request blocked"), request, policy);
      try {
        return finalize(await handler(ctx), request, policy);
      } catch (err) {
        if (err instanceof ApiError)
          return finalize(errorResponse(err.status, err.message), request, policy);
        console.error(err);
        return finalize(
          errorResponse(
            500,
            policy.production ? "Internal server error" : String((err as Error)?.message ?? err),
          ),
          request,
          policy,
        );
      }
    };

  const out: Partial<Record<Method | "OPTIONS", Handler>> = {};
  const allowed = METHODS.filter((m) => handlers[m] || (m === "HEAD" && handlers.GET));
  const notAllowed: Handler = () =>
    jsonResponse(
      { ok: false, error: "Method not allowed" },
      { status: 405, headers: { Allow: [...allowed, "OPTIONS"].join(", ") } },
    );
  for (const method of METHODS) {
    const h = handlers[method] ?? (method === "HEAD" ? handlers.GET : undefined);
    // Unhandled methods get a JSON 405 instead of falling through to the HTML app shell.
    out[method] = wrap(h ?? notAllowed);
  }
  out.OPTIONS = ({ request }) => {
    const policy = originPolicy();
    const origin = request.headers.get("origin");
    const headers = new Headers({ Allow: [...allowed, "OPTIONS"].join(", ") });
    if (isOpenOAuthPath(request)) {
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Allow-Methods", "POST");
      headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    } else if (policy.corsEnabled && origin && policy.allowed.has(origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Credentials", "true");
      headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
      headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
      headers.set("Vary", "Origin");
    }
    return new Response(null, { status: 204, headers });
  };
  return out;
}
