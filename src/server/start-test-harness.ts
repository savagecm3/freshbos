/**
 * Test-only: serves requests through the real TanStack Start API route handlers (src/routes/api/**)
 * in Node, the way the Worker does, without workerd:
 *
 *   Request → route file matched by path → apiHandlers (CSRF, headers) → callDb
 *           → fake FreshbosDatabaseDO namespace → executeOp (in-process, in-memory SQLite)
 *
 * `cloudflare:workers` is mocked with `exports.FreshbosDatabaseDO` running ops in-process. Route files are
 * matched with the router's precedence (static, then `$param`, then the `$` splat), so unknown /api
 * paths reach the JSON 404 catch-all (src/routes/api/$.ts) as in production. Used by createTestApp()
 * in ./test-utils.ts.
 */
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vite-plus/test";
import { APP_COMMIT, APP_VERSION } from "../shared/version";
import type { AppServices } from "./app-context";
import { handleAuthRequest } from "./auth/handler";
import { handleRecovery, recoveryOpResult } from "./backups/recovery";
import type { HoldStore, RecoveryInput, RecoveryState } from "./backups/recovery";
import { applyRestoreCarry } from "./backups/restore-points";
import type { RestoreCarry } from "./backups/restore-points";
import type { SerializedRequest } from "./auth/handler";
import { executeOp } from "./ops/execute";
import type { RequestMeta } from "./ops/types";

type Handler = (ctx: {
  request: Request;
  params: Record<string, string>;
}) => Response | Promise<Response>;
type RouteEntry = { segments: string[]; file: string };

export type StartBackend = {
  services: AppServices;
  adminToken?: string | null;
  /** Worker vars as strings (APP_URL, ENVIRONMENT, ALLOWED_ORIGINS, ...), read by the route helpers. */
  vars: Record<string, string>;
  /** Recovery mode, as the Durable Object enters it when start-up fails. */
  recovery?: RecoveryState | null;
  /** The migration hold store (the R2 bucket). */
  hold?: HoldStore | null;
  /** Counts `restart()` calls (the Durable Object's ctx.abort()). */
  restarts?: number;
};

// The backend the mocked `cloudflare:workers` talks to. Tests in a file run one at a time.
let current: StartBackend | null = null;
let currentEnv: Record<string, unknown> = {};

const databaseNamespace = {
  idFromName: (name: string) => name,
  get: () => ({
    call: async (op: string, input: unknown, meta: RequestMeta) =>
      current!.recovery
        ? recoveryOpResult()
        : rpcCopy(
            await executeOp(
              { services: current!.services, adminToken: current!.adminToken ?? null },
              op,
              rpcCopy(input),
              rpcCopy(meta),
            ),
          ),
    auth: async (request: SerializedRequest) =>
      rpcCopy(await handleAuthRequest(current!.services, rpcCopy(request))),
    recoveryRequest: async (input: RecoveryInput | null, meta: { clientIp: string }) =>
      rpcCopy(
        await handleRecovery(current!.recovery ?? null, rpcCopy(input), {
          sqlite: current!.services.sqlite,
          clientIp: meta.clientIp,
          setupToken: current!.services.env.setupToken,
          hold: current!.hold ?? null,
          current: { appVersion: APP_VERSION, commit: APP_COMMIT },
        }),
      ),
    restart: async () => {
      current!.restarts = (current!.restarts ?? 0) + 1;
      throw new Error("Durable Object reset because its code was updated");
    },
    afterRestore: async (carry: RestoreCarry) =>
      applyRestoreCarry(current!.services.sqlite, rpcCopy(carry), current!.services.recordEvent),
  }),
};

vi.doMock("cloudflare:workers", () => ({
  get env() {
    return currentEnv;
  },
  exports: { FreshbosDatabaseDO: databaseNamespace },
}));

const API_DIR = fileURLToPath(new URL("../routes/api", import.meta.url));

function listRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listRouteFiles(full));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"))
      out.push(full);
  }
  return out;
}

/** Same precedence as the router: static segments beat `$param`, which beats the `$` splat. */
function rank(segment: string): number {
  if (segment === "$") return 2;
  if (segment.startsWith("$")) return 1;
  return 0;
}

let routes: RouteEntry[] | null = null;
function routeTable(): RouteEntry[] {
  if (routes) return routes;
  routes = listRouteFiles(API_DIR)
    .map((file) => ({ file, segments: relative(API_DIR, file).replace(/\.ts$/, "").split(sep) }))
    .sort((a, b) => {
      const n = Math.max(a.segments.length, b.segments.length);
      for (let i = 0; i < n; i++) {
        const ra = a.segments[i] === undefined ? -1 : rank(a.segments[i]!);
        const rb = b.segments[i] === undefined ? -1 : rank(b.segments[i]!);
        if (ra !== rb) return ra - rb;
      }
      return b.segments.length - a.segments.length;
    });
  return routes;
}

function matchRoute(pathname: string): { file: string; params: Record<string, string> } | null {
  if (!pathname.startsWith("/api/")) return null;
  const parts = pathname
    .slice("/api/".length)
    .split("/")
    .map((p) => decodeURIComponent(p));
  for (const route of routeTable()) {
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < route.segments.length; i++) {
      const seg = route.segments[i]!;
      if (seg === "$") {
        params._splat = parts.slice(i).join("/");
        return { file: route.file, params };
      }
      const part = parts[i];
      if (part === undefined || part === "") {
        ok = false;
        break;
      }
      if (seg.startsWith("$")) params[seg.slice(1)] = part;
      else if (seg !== part) {
        ok = false;
        break;
      }
    }
    if (ok && parts.length === route.segments.length) return { file: route.file, params };
  }
  return null;
}

/** Workers RPC copies values with structured clone; do the same so nothing leaks by reference. */
const rpcCopy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

/** Serves one request through the Start API routes against `backend`. */
export async function startFetch(backend: StartBackend, request: Request): Promise<Response> {
  current = backend;
  currentEnv = { ...backend.vars };

  const url = new URL(request.url);
  const matched = matchRoute(url.pathname);
  if (!matched)
    return new Response(JSON.stringify({ ok: false, error: "Not found" }), { status: 404 });
  const mod = (await import(/* @vite-ignore */ matched.file)) as {
    Route: { options: { server?: { handlers?: Record<string, Handler> } } };
  };
  const handler = mod.Route.options.server?.handlers?.[request.method.toUpperCase()];
  if (!handler)
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
      status: 405,
    });
  return handler({ request, params: matched.params });
}
