/** Helpers for running the API in-process against an in-memory SQLite database (tests only). */
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../db/client";
import { createServices, prepareDatabase } from "./app-context";
import type { AppDeps, RuntimeEnv } from "./app-context";
import type { FileStorage } from "./file-storage";
import { configureSecretKey } from "./security/secret-box";
import { configureEmailRuntime } from "./services/email-service";
import { createSqliteFileStorage } from "./storage/sqlite-file-storage";
import { startFetch } from "./start-test-harness";
import type { StartBackend } from "./start-test-harness";

export function createMemoryStorage(): FileStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async get(key) {
      const b = objects.get(key);
      return b ? { body: b, size: b.byteLength } : null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/**
 * The API as the Worker serves it: every request goes through the TanStack Start route handlers
 * (src/routes/api/**) and the ops, run in-process (see ./start-test-harness.ts), with the same
 * startup steps as the Durable Object constructor (src/server/runtime/database-do.ts).
 */
export function createTestApp(
  envOverrides: Partial<RuntimeEnv> = {},
  options: {
    adminToken?: string | null;
    /** Fake outbound HTTP for integrations that run in the Durable Object (FreshBooks import). */
    fetch?: AppDeps["fetch"];
    /** Records alarm requests (the Durable Object would call ctx.storage.setAlarm). */
    scheduleAlarm?: AppDeps["scheduleAlarm"];
    /** Collects work an op left running after its response (the Durable Object's ctx.waitUntil). */
    defer?: AppDeps["defer"];
    /** "database": files go in the file_blobs table, like a Worker with no R2 bucket. */
    fileStorage?: "memory" | "database";
  } = {},
) {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  // Same as the Durable Object: the versioned migrations add the tables newer than the baseline.
  migrateDatabase(database.sqlite);
  /** The in-memory file store (unused, and empty, with `fileStorage: "database"`). */
  const storage = createMemoryStorage();
  const fileStorage =
    options.fileStorage === "database" ? createSqliteFileStorage(database.sqlite) : storage;
  const env: RuntimeEnv = {
    runtime: "worker",
    appUrl: "https://books.example.com",
    production: true,
    allowedOrigins: [],
    stripeSecretKey: null,
    stripeWebhookSecret: null,
    ...envOverrides,
  };
  const deps: AppDeps = {
    db: database.db,
    sqlite: database.sqlite,
    storage: fileStorage,
    env,
    fetch: options.fetch,
    scheduleAlarm: options.scheduleAlarm,
    defer: options.defer,
  };
  configureEmailRuntime({ runtime: env.runtime, env: env.vars });
  // Process-wide, like the Durable Object's startup: an app without the key really has no encryption.
  configureSecretKey(
    typeof env.vars?.SETTINGS_ENCRYPTION_KEY === "string" ? env.vars.SETTINGS_ENCRYPTION_KEY : null,
  );
  prepareDatabase(deps);
  const services = createServices(deps);
  const vars: Record<string, string> = env.production ? {} : { ENVIRONMENT: "development" };
  if (env.appUrl) vars.APP_URL = env.appUrl;
  if (env.allowedOrigins.length) vars.ALLOWED_ORIGINS = env.allowedOrigins.join(",");
  const backend: StartBackend = { services, adminToken: options.adminToken ?? null, vars };
  /** `app.request(url, init)` for raw requests (non-JSON bodies, binary responses). */
  const app = {
    request: (url: string, init?: RequestInit) => startFetch(backend, new Request(url, init)),
  };

  let cookie = "";
  async function request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await startFetch(
      backend,
      new Request(`https://books.example.com${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    // A small cookie jar: the session cookie, and Better Auth's other cookies (two-factor sign-in).
    for (const header of res.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(";");
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
      const jar = new Map(
        cookie
          .split(/;\s*/)
          .filter(Boolean)
          .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const),
      );
      if (!value || expired) jar.delete(name);
      else jar.set(name, value);
      cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    const json = (await res.json().catch(() => ({}))) as any;
    return { status: res.status, json, headers: res.headers };
  }

  return {
    app,
    /** What the fake Durable Object serves: set `recovery`, `hold`; read `restarts`. */
    backend,
    ...database,
    services,
    storage,
    request,
    setCookie(value: string) {
      cookie = value;
    },
    getCookie() {
      return cookie;
    },
    close() {
      database.sqlite.close();
    },
  };
}

export const TEST_OWNER = {
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  password: "correct-horse-battery",
};

export const TEST_BUSINESS = {
  name: "Acme Inc.",
  country: "US",
  currency: "USD",
  timezone: "America/New_York",
};
