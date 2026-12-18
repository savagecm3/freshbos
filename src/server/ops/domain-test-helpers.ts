/**
 * Test helper: runs ops through `executeOp` (session, RBAC, input validation, op) against the
 * in-memory database of a test app, with that app's session cookie. Used by the ported API tests.
 */
import type { DatabaseClient } from "../../db/client";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { createServices } from "../app-context";
import type { RuntimeEnv } from "../app-context";
import type { FileStorage } from "../file-storage";
import { executeOp } from "./execute";
import type { OpName } from "./index";

export type OpTestTarget = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  storage: FileStorage;
  getCookie(): string;
};

export const TEST_RUNTIME_ENV: RuntimeEnv = {
  runtime: "worker",
  appUrl: "https://books.example.com",
  production: true,
  allowedOrigins: [],
  stripeSecretKey: null,
  stripeWebhookSecret: null,
};

export type OpCallResult = {
  status: number;
  json: any;
  headers: Array<[string, string]>;
  data: any;
};

/**
 * `call(method, path, op, input)` runs `op` as the request `method path` would (RBAC is checked
 * against that method and path), with the target's current cookie. `json` is what the HTTP route
 * would send: the op's data, or `{ ok: false, error, ...details }`.
 */
export function opCaller(target: OpTestTarget, env: Partial<RuntimeEnv> = {}) {
  const services = createServices({
    db: target.db,
    sqlite: target.sqlite as never,
    storage: target.storage,
    env: { ...TEST_RUNTIME_ENV, ...env },
  });
  return async function call(
    method: string,
    path: string,
    op: OpName,
    input?: unknown,
  ): Promise<OpCallResult> {
    const cookie = target.getCookie();
    const result = await executeOp({ services, adminToken: null }, op, input, {
      method,
      url: `https://books.example.com${path}`,
      cookie: cookie || null,
      authorization: null,
      userAgent: "vitest",
      forwardedProto: null,
      clientIp: "127.0.0.1",
    });
    const json = result.ok
      ? result.data
      : { ...(result.details ?? {}), ok: false, error: result.error };
    return {
      status: result.status,
      json,
      headers: result.headers,
      data: result.ok ? result.data : undefined,
    };
  };
}
