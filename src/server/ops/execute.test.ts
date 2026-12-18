import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { createServices } from "../app-context";
import { ensureAuthTables } from "../services/auth-store";
import { createMemoryStorage, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { executeOp } from "./execute";
import type { RequestMeta } from "./types";

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

function setup(adminToken: string | null = null) {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  ensureAuthTables(database.sqlite);
  closers.push(() => database.sqlite.close());
  const services = createServices({
    db: database.db,
    sqlite: database.sqlite,
    storage: createMemoryStorage(),
    env: {
      runtime: "worker",
      appUrl: "https://books.example.com",
      production: true,
      allowedOrigins: [],
      stripeSecretKey: null,
      stripeWebhookSecret: null,
    },
  });
  const deps = { services, adminToken };
  const meta = (method: string, path: string, extra: Partial<RequestMeta> = {}): RequestMeta => ({
    method,
    url: `https://books.example.com${path}`,
    cookie: null,
    authorization: null,
    userAgent: "vitest",
    forwardedProto: null,
    clientIp: "127.0.0.1",
    ...extra,
  });
  return { deps, meta, database };
}

const setupInput = { business: TEST_BUSINESS, owner: TEST_OWNER };

describe("executeOp", () => {
  it("returns 404 for unknown ops", async () => {
    const { deps, meta } = setup();
    const res = await executeOp(deps, "nope.nothing", undefined, meta("GET", "/api/x"));
    expect(res).toMatchObject({ ok: false, status: 404 });
    const proto = await executeOp(deps, "toString", undefined, meta("GET", "/api/x"));
    expect(proto.status).toBe(404);
  });

  it("runs first-run setup, sets the session cookie and refuses a second setup", async () => {
    const { deps, meta, database } = setup();
    const status = await executeOp(
      deps,
      "setup.status",
      undefined,
      meta("GET", "/api/setup/status"),
    );
    expect(status).toMatchObject({ ok: true, data: { needsSetup: true, appName: "Freshbos" } });

    const done = await executeOp(deps, "setup.complete", setupInput, meta("POST", "/api/setup"));
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.data).toMatchObject({
      ok: true,
      authenticated: true,
      user: { email: TEST_OWNER.email },
    });
    expect(JSON.stringify(done.data)).not.toContain(TEST_OWNER.password);
    const cookie = done.headers.find(([k]) => k === "Set-Cookie")?.[1] ?? "";
    expect(cookie).toMatch(
      /^freshbos_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/,
    );
    // A fresh install starts with the default expense categories.
    const categories = database.sqlite
      .prepare("SELECT COUNT(*) AS n FROM expense_categories")
      .get() as { n: number };
    expect(categories.n).toBeGreaterThan(0);

    const again = await executeOp(deps, "setup.complete", setupInput, meta("POST", "/api/setup"));
    expect(again).toMatchObject({ ok: false, status: 409 });
  });

  it("validates op input inside the DO", async () => {
    const { deps, meta } = setup();
    const res = await executeOp(
      deps,
      "setup.complete",
      { business: {}, owner: {} },
      meta("POST", "/api/setup"),
    );
    expect(res).toMatchObject({ ok: false, status: 400 });
    if (!res.ok) expect(res.error).toMatch(/^business\.name: /);
  });

  it("requires a session for session ops and accepts the setup cookie", async () => {
    const { deps, meta } = setup();
    const anon = await executeOp(
      deps,
      "business.getProfile",
      undefined,
      meta("GET", "/api/business-profile"),
    );
    expect(anon).toMatchObject({ ok: false, status: 401, error: "unauthorized" });

    const done = await executeOp(deps, "setup.complete", setupInput, meta("POST", "/api/setup"));
    const cookie = (done.headers.find(([k]) => k === "Set-Cookie")?.[1] ?? "").split(";")[0];
    const res = await executeOp(
      deps,
      "business.getProfile",
      undefined,
      meta("GET", "/api/business-profile", { cookie }),
    );
    expect(res).toMatchObject({
      ok: true,
      status: 200,
      data: { name: TEST_BUSINESS.name, currency: TEST_BUSINESS.currency },
    });
  });

  it("admin ops are 404 without a token and 401 with a wrong one", async () => {
    const off = setup(null);
    expect(
      await executeOp(off.deps, "admin.status", undefined, off.meta("GET", "/api/admin/status")),
    ).toMatchObject({ status: 404 });

    const on = setup("a-very-long-admin-seed-token");
    const wrong = await executeOp(
      on.deps,
      "admin.status",
      undefined,
      on.meta("GET", "/api/admin/status", { authorization: "Bearer nope" }),
    );
    expect(wrong).toMatchObject({ ok: false, status: 401 });
    const right = await executeOp(
      on.deps,
      "admin.seedSql",
      { statements: ["CREATE TABLE seed_check (id INTEGER)", "INSERT INTO seed_check VALUES (1)"] },
      on.meta("POST", "/api/admin/seed-sql", {
        authorization: "Bearer a-very-long-admin-seed-token",
      }),
    );
    expect(right).toMatchObject({ ok: true, data: { statementsExecuted: 2 } });
    expect(on.database.sqlite.prepare("SELECT COUNT(*) AS n FROM seed_check").get()).toEqual({
      n: 1,
    });
  });
});

describe("setup protection on a public deployment", () => {
  function protectedSetup(env: Record<string, unknown>) {
    const ctx = setup();
    Object.assign((ctx.deps.services as any).env, env);
    return ctx;
  }

  it("requires the logged one-time code in production, but not on localhost", async () => {
    const { deps, meta } = protectedSetup({ setupProtection: "code" });
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (msg: string) => logged.push(String(msg));
    try {
      const status = await executeOp(
        deps,
        "setup.status",
        undefined,
        meta("GET", "/api/setup/status"),
      );
      expect(status).toMatchObject({
        ok: true,
        data: { needsSetup: true, setupCodeRequired: true, setupCodeKind: "code" },
      });
      const local = await executeOp(deps, "setup.status", undefined, {
        ...meta("GET", "/api/setup/status"),
        url: "http://localhost:5173/api/setup/status",
      });
      expect(local).toMatchObject({ ok: true, data: { setupCodeRequired: false } });
    } finally {
      console.warn = warn;
    }
    const code = logged.join("\n").match(/setup code[^:]*: (\S+)/)?.[1];
    expect(code).toBeTruthy();
    expect(
      await executeOp(deps, "setup.complete", setupInput, meta("POST", "/api/setup")),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await executeOp(
        deps,
        "setup.complete",
        { ...setupInput, setupCode: "wrong" },
        meta("POST", "/api/setup"),
      ),
    ).toMatchObject({ status: 403 });
    const allowed = await executeOp(
      deps,
      "setup.complete",
      { ...setupInput, setupCode: code },
      meta("POST", "/api/setup"),
    );
    expect(allowed.ok).toBe(true);
  });

  it("requires SETUP_TOKEN when it is set, even on localhost", async () => {
    const { deps, meta } = protectedSetup({
      setupProtection: "token",
      setupToken: "a-long-setup-token",
    });
    const localMeta = (m: string, p: string) => ({
      ...meta(m, p),
      url: `http://localhost:5173${p}`,
    });
    const status = await executeOp(
      deps,
      "setup.status",
      undefined,
      localMeta("GET", "/api/setup/status"),
    );
    expect(status).toMatchObject({
      ok: true,
      data: { setupCodeRequired: true, setupCodeKind: "token" },
    });
    expect(
      await executeOp(deps, "setup.complete", setupInput, localMeta("POST", "/api/setup")),
    ).toMatchObject({ status: 403 });
    const allowed = await executeOp(
      deps,
      "setup.complete",
      { ...setupInput, setupCode: "a-long-setup-token" },
      localMeta("POST", "/api/setup"),
    );
    expect(allowed.ok).toBe(true);
  });
});

describe("setup code", () => {
  it("requires the logged one-time code when users exist but nobody can sign in", async () => {
    const { deps, meta, database } = setup();
    database.sqlite
      .prepare(
        "INSERT INTO users (source_id, email, first_name, raw_json) VALUES ('u-imported', 'owner@example.com', 'Imported', '{}')",
      )
      .run();
    const warn = console.warn;
    const logged: string[] = [];
    console.warn = (msg: string) => logged.push(String(msg));
    try {
      const status = await executeOp(
        deps,
        "setup.status",
        undefined,
        meta("GET", "/api/setup/status"),
      );
      expect(status).toMatchObject({
        ok: true,
        data: { needsSetup: true, setupCodeRequired: true },
      });
    } finally {
      console.warn = warn;
    }
    const code = logged.join("\n").match(/setup code[^:]*: (\S+)/)?.[1];
    expect(code).toBeTruthy();
    const denied = await executeOp(deps, "setup.complete", setupInput, meta("POST", "/api/setup"));
    expect(denied).toMatchObject({ ok: false, status: 403 });
    const allowed = await executeOp(
      deps,
      "setup.complete",
      { ...setupInput, setupCode: code },
      meta("POST", "/api/setup"),
    );
    expect(allowed.ok).toBe(true);
  });
});
