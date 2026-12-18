/**
 * Runs one op inside the Durable Object: resolves the session, enforces access/RBAC, validates the
 * input, runs the op and turns the outcome (or any thrown error) into a plain `OpResult` that can be
 * returned over Workers RPC. Runtime-agnostic, so it is unit-tested against in-memory SQLite.
 */
import { ZodError } from "zod";
import type { AppServices, AuthInfo } from "../app-context";
import { safeEqual } from "../security/passwords";
import {
  checkApiEndpointPermission,
  getTeamMemberByUserId,
  parseSessionTokenFromHeaders,
  touchLastLogin,
} from "../services/auth-service";
import {
  API_TOKEN_PREFIX,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  createSession,
  getApiToken,
  getSession,
} from "../services/auth-store";
import { rememberRequestOrigin } from "../services/document-assets";
import { authSecret } from "../auth/handler";
import { looksLikeJwt, verifyMcpAccessToken } from "../auth/mcp-token";
import { readSessionToken, signSessionToken } from "../auth/session-cookie";
import { MCP_PATH, originOf } from "../auth/mcp-http";
import { ops } from "./index";
import type { OpName } from "./index";
import { OpError } from "./types";
import type { OpContext, OpResult, RequestMeta } from "./types";

const INACTIVE_STATUSES = new Set(["Suspended", "Archived", "Deleted"]);

export type ExecuteDeps = {
  services: AppServices;
  /** ADMIN_SEED_TOKEN, if configured. */
  adminToken: string | null;
  databaseSize?: () => number;
};

function isHttps(meta: RequestMeta, appUrl: string | null): boolean {
  if (appUrl?.startsWith("https://")) return true;
  try {
    if (new URL(meta.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return meta.forwardedProto === "https";
}

function zodMessage(err: ZodError): string {
  const issue = err.issues[0];
  if (!issue) return "Invalid input";
  return issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message;
}

/** Maps any thrown error to a status + message (internal details hidden in production). */
export function errorToResult(
  err: unknown,
  production: boolean,
): { status: number; error: string; details?: Record<string, unknown> } {
  if (err instanceof OpError)
    return { status: err.status, error: err.message, details: err.details };
  if (err instanceof ZodError) return { status: 400, error: zodMessage(err) };
  if (err instanceof SyntaxError) return { status: 400, error: err.message || "Invalid input" };
  const status =
    typeof (err as { status?: unknown })?.status === "number"
      ? Number((err as { status: number }).status)
      : 500;
  const expected = status < 500 || status === 501 || status === 502 || status === 503;
  if (!expected) console.error(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 401) return { status, error: "unauthorized" };
  return { status, error: !expected && production ? "Internal server error" : message || "Error" };
}

export async function executeOp(
  deps: ExecuteDeps,
  name: string,
  rawInput: unknown,
  meta: RequestMeta,
): Promise<OpResult> {
  const { services } = deps;
  const headers: Array<[string, string]> = [];
  const fail = (status: number, error: string, details?: Record<string, unknown>): OpResult => ({
    ok: false,
    status,
    error,
    details,
    headers,
  });

  const op = Object.hasOwn(ops, name) ? ops[name as OpName] : undefined;
  if (!op) return fail(404, "Not found");

  try {
    const pathname = new URL(meta.url).pathname;
    const cookieFor = (value: string, maxAgeSeconds: number) =>
      `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isHttps(meta, services.env.appUrl) ? "; Secure" : ""}`;
    // Better Auth's session cookie: the token signed with its secret.
    const setSessionCookie = (token: string) =>
      headers.push([
        "Set-Cookie",
        cookieFor(
          encodeURIComponent(signSessionToken(token, authSecret(services))),
          Math.floor(SESSION_TTL_MS / 1000),
        ),
      ]);
    const viaBearer = (meta.authorization ?? "").toLowerCase().startsWith("bearer ");

    // Admin ops authenticate with the seed token only; they never look at sessions.
    let session: AuthInfo | null = null;
    if (op.access === "admin") {
      if (!deps.adminToken) return fail(404, "Not found");
      if (!safeEqual(meta.authorization ?? "", `Bearer ${deps.adminToken}`))
        return fail(401, "Unauthorized");
    } else {
      // A Better Auth session (cookie or bearer), a personal access token (`fbos_...`), or on
      // /api/mcp an OAuth access token of a connected app, of an active member. Sliding expiry
      // re-sends the cookie.
      const raw = parseSessionTokenFromHeaders({
        authorization: meta.authorization ?? undefined,
        cookie: meta.cookie ?? undefined,
      });
      const isApiToken = Boolean(raw && raw.startsWith(API_TOKEN_PREFIX));
      const isOAuthToken = Boolean(raw && viaBearer && looksLikeJwt(raw));
      const token =
        raw && !isApiToken && !isOAuthToken ? readSessionToken(raw, authSecret(services)) : raw;
      const apiToken = isApiToken ? getApiToken(services.sqlite, token) : null;
      // OAuth access tokens only work on the MCP endpoint of the host they were issued for
      // (RFC 8707 audience): anywhere else they authenticate nobody.
      const oauth =
        isOAuthToken && raw && pathname === MCP_PATH
          ? await verifyMcpAccessToken(services, originOf(meta.url, meta.forwardedProto), raw)
          : null;
      const found =
        !isApiToken && !isOAuthToken && token ? getSession(services.sqlite, token) : null;
      const userSourceId =
        apiToken?.userSourceId ?? oauth?.userSourceId ?? found?.userSourceId ?? null;
      const member = userSourceId ? getTeamMemberByUserId(services.db, userSourceId) : null;
      const active = member && !INACTIVE_STATUSES.has(member.status) ? member : null;
      session =
        active && token
          ? {
              userSourceId: active.userSourceId,
              member: active,
              token,
              ...(apiToken ? { readOnly: apiToken.readOnly, apiTokenId: apiToken.id } : {}),
              ...(oauth ? { readOnly: oauth.readOnly, oauthGrantId: oauth.clientId } : {}),
            }
          : null;
      if (found?.refreshed && session && !viaBearer) setSessionCookie(session.token);

      if (op.access === "session") {
        if ((!found && !apiToken && !oauth) || !member) return fail(401, "unauthorized");
        if (!active)
          return fail(403, `This account is ${member.status.toLowerCase()}.`, {
            status: member.status,
          });
        // Read-only API tokens cannot call mutating REST endpoints.
        // (/api/mcp uses POST for JSON-RPC and enforces readOnly per tool inside the MCP handler.)
        if (
          apiToken?.readOnly &&
          pathname !== "/api/mcp" &&
          (meta.method === "POST" ||
            meta.method === "PUT" ||
            meta.method === "PATCH" ||
            meta.method === "DELETE")
        ) {
          return fail(403, "This API token is read-only");
        }
        const perm = checkApiEndpointPermission(meta.method, pathname, active.permissions);
        if (!perm.allowed) {
          return fail(403, perm.reason || "Access denied for your role", {
            role: active.role,
            requiredModule: perm.requiredModule ?? null,
            requiredCapability: perm.requiredCapability ?? null,
          });
        }
      }
    }

    let status = 200;
    // Portal links in document emails need a base URL when APP_URL isn't configured.
    rememberRequestOrigin(meta.url);
    const ctx: OpContext = {
      db: services.db,
      sqlite: services.sqlite,
      storage: services.storage,
      env: services.env,
      services,
      session,
      request: meta,
      databaseSize: () => deps.databaseSize?.() ?? 0,
      setStatus: (s) => {
        status = s;
      },
      appendHeader: (n, v) => headers.push([n, v]),
      startSession: (member) => {
        const { token } = createSession(services.sqlite, member.userSourceId, meta.userAgent);
        touchLastLogin(services.db, member.userSourceId);
        setSessionCookie(token);
        return token;
      },
      setSessionCookie,
      clearSessionCookie: () => headers.push(["Set-Cookie", cookieFor("", 0)]),
    };

    const input = op.input ? op.input.parse(rawInput ?? {}) : undefined;
    const data = await (op.run as (c: OpContext, i: unknown) => unknown)(ctx, input);
    return { ok: true, status, data, headers };
  } catch (err) {
    const mapped = errorToResult(err, services.env.production);
    return fail(mapped.status, mapped.error, mapped.details);
  }
}
