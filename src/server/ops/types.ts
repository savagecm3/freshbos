/**
 * Operation ("op") types. An op is one unit of API work that runs INSIDE the Durable Object, next to
 * the synchronous SQLite database. HTTP route handlers (src/routes/api/**) never touch the database:
 * they call an op through `callDb()` (src/server/rpc.ts), which makes exactly one Workers RPC call.
 *
 * See docs/api-architecture.md for how to add one.
 */
import type { ZodType } from "zod";
import type { AppServices, AuthInfo, RuntimeEnv } from "../app-context";
import type { FileStorage } from "../file-storage";
import type { TeamMemberRecord } from "../services/auth-service";

/** What the DO needs to know about the HTTP request. Plain data, so it can cross the RPC boundary. */
export type RequestMeta = {
  method: string;
  /** Full request URL. */
  url: string;
  cookie: string | null;
  authorization: string | null;
  userAgent: string | null;
  /** First hop of X-Forwarded-Proto, if any. */
  forwardedProto: string | null;
  /** CF-Connecting-IP (or "unknown"). Used for rate limiting. */
  clientIp: string;
};

/**
 * Who may run an op. Checked inside the DO before `run`:
 * - "public":  anyone (the session is still resolved, so `ctx.session` may be set).
 * - "session": a signed-in, active team member whose role may use `request.method` + path
 *              (the RBAC table in checkApiEndpointPermission).
 * - "admin":   `Authorization: Bearer <ADMIN_SEED_TOKEN>`; 404 when no token is configured.
 */
export type OpAccess = "public" | "session" | "admin";

export type OpContext = {
  db: AppServices["db"];
  sqlite: AppServices["sqlite"];
  storage: FileStorage;
  env: RuntimeEnv;
  /** The runtime services (recordEvent, database handles, storage, env). */
  services: AppServices;
  /** The signed-in member, or null. Always set for "session" ops. */
  session: AuthInfo | null;
  request: RequestMeta;
  /** Size of the SQLite database in bytes (Durable Object storage), when known. */
  databaseSize(): number;
  /** Set the HTTP status of a successful response (default 200). */
  setStatus(status: number): void;
  /** Append a response header (e.g. Set-Cookie). */
  appendHeader(name: string, value: string): void;
  /** Create a session for `member` and set the session cookie. Returns the token. */
  startSession(member: TeamMemberRecord): string;
  setSessionCookie(token: string): void;
  clearSessionCookie(): void;
};

export type OpDefinition<TInput, TOutput> = {
  access: OpAccess;
  /** Validates the input inside the DO (the trust boundary). Omit for ops without input. */
  input?: ZodType<TInput, any>;
  run: (ctx: OpContext, input: TInput) => TOutput | Promise<TOutput>;
};

/** Identity helper that keeps the input/output types of an op. */
export function defineOp<TInput = undefined, TOutput = unknown>(
  def: OpDefinition<TInput, TOutput>,
): OpDefinition<TInput, TOutput> {
  return def;
}

/** Throw from an op to return a specific HTTP status. `details` are merged into the JSON error body. */
export class OpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OpError";
  }
}

/** What crosses the RPC boundary back to the route handler. Never a thrown error. */
export type OpResult<T = unknown> =
  | { ok: true; status: number; data: T; headers: Array<[string, string]> }
  | {
      ok: false;
      status: number;
      error: string;
      details?: Record<string, unknown>;
      headers: Array<[string, string]>;
    };
