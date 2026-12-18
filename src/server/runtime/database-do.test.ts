/**
 * The database Durable Object's start-up, with its storage faked on better-sqlite3: a restore
 * point before pending migrations, recovery mode when a migration throws, and the hold a restore
 * from /recovery leaves so this version doesn't migrate the restored data again.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { MIGRATIONS, migrateDatabase } from "../../db/migrations";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { enterRecovery, MIGRATION_HOLD_KEY } from "../backups/recovery";
import { configurePitr, listRestorePoints, recordRestorePoint } from "../backups/restore-points";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  env: {},
  exports: {},
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => null }));

const { FreshbosDatabaseDO } = await import("./database-do");

type Database = ReturnType<typeof createDatabase>;

/** `ctx.storage` on better-sqlite3: the SQL API, transactionSync, alarms and PITR. */
function fakeStorage(database: Database) {
  const sqlite = database.sqlite;
  let n = 0;
  return {
    sql: {
      get databaseSize() {
        return 0;
      },
      exec(query: string, ...bindings: unknown[]) {
        const stmt = sqlite.prepare(query);
        const rows = stmt.reader
          ? (stmt.all(...bindings) as Array<Record<string, unknown>>)
          : (stmt.run(...bindings), []);
        return {
          toArray: () => rows,
          one: () => rows[0],
          raw: () => rows.map((r) => Object.values(r))[Symbol.iterator](),
          next: () => ({ done: true, value: undefined }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          columnNames: stmt.reader ? stmt.columns().map((c) => c.name) : [],
          rowsRead: rows.length,
          rowsWritten: 0,
        };
      },
    },
    transactionSync: <T>(fn: () => T): T => sqlite.transaction(fn)(),
    getAlarm: async () => null,
    setAlarm: async () => {},
    getCurrentBookmark: vi.fn(async () => `bookmark-${++n}`),
    onNextSessionRestoreBookmark: vi.fn(async () => `undo-${++n}`),
  };
}

function fakeBucket() {
  const objects = new Map<string, string>();
  return {
    objects,
    get: async (key: string) =>
      objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null,
    put: async (key: string, value: string) => {
      objects.set(key, value);
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
  };
}

/** Starts the object and waits for start-up (blockConcurrencyWhile). */
async function start(
  database: Database,
  env: Record<string, unknown> = {},
  storageOverrides: Partial<ReturnType<typeof fakeStorage>> = {},
) {
  const storage = { ...fakeStorage(database), ...storageOverrides };
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    id: { toString: () => "primary" },
    waitUntil: () => {},
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()),
    abort: vi.fn(),
  };
  const object = new FreshbosDatabaseDO(
    ctx as never,
    {
      ENVIRONMENT: "production",
      SETUP_TOKEN: "a-setup-token-123",
      ...env,
    } as never,
  );
  await ready;
  return { object, storage, ctx };
}

/** A database one version behind (an update brings the newest migration), or `behind` versions. */
function oldDatabase(behind = 1): Database {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  for (const m of MIGRATIONS.slice(-behind))
    database.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(m.id);
  return database;
}

const meta = {
  method: "GET",
  url: "https://books.example.com/api/health",
  cookie: null,
  authorization: null,
  userAgent: null,
  forwardedProto: null,
  clientIp: "203.0.113.9",
};

const last = MIGRATIONS.length - 1;
const savedMigrations = [{ ...MIGRATIONS[last - 1]! }, { ...MIGRATIONS[last]! }];
afterEach(() => {
  Object.assign(MIGRATIONS[last - 1]!, savedMigrations[0]);
  Object.assign(MIGRATIONS[last]!, savedMigrations[1]);
  configurePitr(null);
  vi.restoreAllMocks();
});

describe("FreshbosDatabaseDO start-up", () => {
  it("saves a restore point, then migrates", async () => {
    const database = oldDatabase();
    const { object, storage } = await start(database);
    expect(storage.getCurrentBookmark).toHaveBeenCalledTimes(1);
    const points = listRestorePoints(database.sqlite);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ bookmark: "bookmark-1", kind: "update" });
    const health = await object.call("system.health", undefined, meta);
    expect(health.ok).toBe(true);
  });

  it("saves no restore point when nothing is pending", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    const { storage } = await start(database);
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
  });

  it("enters recovery mode when a migration throws, and the token is required", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const database = oldDatabase();
    MIGRATIONS[MIGRATIONS.length - 1]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
    const { object, storage, ctx } = await start(database, { FILES: fakeBucket() });

    const health = await object.call("system.health", undefined, meta);
    expect(health).toMatchObject({ ok: false, status: 503, details: { recovery: true } });
    const auth = await object.auth({
      method: "GET",
      url: "https://books.example.com/api/auth/get-session",
      headers: [],
      body: null,
    });
    expect(auth.status).toBe(503);

    expect((await object.recoveryRequest(null, meta)).body).toMatchObject({ recovery: true });
    const denied = await object.recoveryRequest({ action: "status", code: "nope" }, meta);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain("widgets");
    const status = await object.recoveryRequest(
      { action: "status", code: "a-setup-token-123" },
      meta,
    );
    expect(status.status).toBe(200);
    expect(status.body.error).toContain("no such column: widgets.colour");
    expect(status.body.restorePoint).toMatchObject({ id: 1 });

    const restored = await object.recoveryRequest(
      { action: "restore", code: "a-setup-token-123" },
      meta,
    );
    expect(restored.status).toBe(200);
    expect(restored.restart).toBe(true);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
    await object.restart();
    expect(ctx.abort).toHaveBeenCalled();
  });

  it("doesn't migrate again while a restore holds this version back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const database = oldDatabase();
    const bucket = fakeBucket();
    bucket.objects.set(
      MIGRATION_HOLD_KEY,
      JSON.stringify({ appVersion: APP_VERSION, commit: APP_COMMIT, schemaVersion: 16, at: "" }),
    );
    const { object, storage } = await start(database, { FILES: bucket });
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
    expect((await object.call("system.health", undefined, meta)).status).toBe(503);
    const latest = Math.max(...MIGRATIONS.map((m) => m.id));
    const applied = database.sqlite
      .prepare("SELECT id FROM schema_migrations WHERE id = ?")
      .all(latest);
    expect(applied).toEqual([]);

    // "Try the update again" drops the hold.
    const retry = await object.recoveryRequest(
      { action: "retry", code: "a-setup-token-123" },
      meta,
    );
    expect(retry.restart).toBe(true);
    expect(bucket.objects.has(MIGRATION_HOLD_KEY)).toBe(false);

    // Another version (the rollback, or a fixed release) ignores a hold.
    bucket.objects.set(
      MIGRATION_HOLD_KEY,
      JSON.stringify({ appVersion: "0.0.1-other", commit: "abc", schemaVersion: 16, at: "" }),
    );
    const other = await start(database, { FILES: bucket });
    expect((await other.object.call("system.health", undefined, meta)).ok).toBe(true);
  });
});

// Regression tests for #116 (bugs 2 and 3), reported with failing tests by @tommyent.
describe("recovery offers only this update's restore point", () => {
  const code = "a-setup-token-123";
  const failLatest = () => {
    MIGRATIONS[last]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
  };

  it("doesn't offer the restore point of an earlier update", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const latest = MIGRATIONS[last]!.id;
    const database = oldDatabase();
    recordRestorePoint(database.sqlite, {
      bookmark: "three-weeks-ago",
      kind: "update",
      schemaFrom: latest - 2,
      schemaTo: latest - 1,
      appVersion: "0.1.0",
      note: "The previous update",
      createdAt: new Date(Date.now() - 21 * 86_400_000).toISOString(),
    });
    failLatest();
    // This update saved no point: the bookmark call failed.
    const { object, storage } = await start(
      database,
      {},
      {
        getCurrentBookmark: vi.fn(async () => {
          throw new Error("bookmark unavailable");
        }),
      },
    );
    const status = await object.recoveryRequest({ action: "status", code }, meta);
    expect(status.body.restorePoint).toBeNull();
    const restore = await object.recoveryRequest({ action: "restore", code }, meta);
    expect(restore.status).toBe(404);
    expect(restore.body.error).toContain("This update saved no restore point");
    expect(storage.onNextSessionRestoreBookmark).not.toHaveBeenCalled();
  });

  it("restores the point from before the update after restarts in recovery", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase(2);
    // The update brings two migrations: the first works, the second throws.
    MIGRATIONS[last - 1]!.up = () => {};
    failLatest();
    let n = 0;
    const getCurrentBookmark = vi.fn(async () => `bookmark-${++n}`);
    await start(database, {}, { getCurrentBookmark }); // the deploy
    await start(database, {}, { getCurrentBookmark }); // restarts while in recovery
    const { object, storage } = await start(database, {}, { getCurrentBookmark });
    // One point, saved before the first start: none of the half-updated database.
    expect(getCurrentBookmark).toHaveBeenCalledTimes(1);
    expect(listRestorePoints(database.sqlite)).toHaveLength(1);
    const restore = await object.recoveryRequest({ action: "restore", code }, meta);
    expect(restore.status).toBe(200);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
  });

  it("saves a new point for a fresh attempt after a restore", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase();
    const latest = MIGRATIONS[last]!.id;
    const old = new Date(Date.now() - 7 * 86_400_000).toISOString();
    // The first attempt at this update, then a restore (its undo point) ended it.
    recordRestorePoint(database.sqlite, {
      bookmark: "first-attempt",
      kind: "update",
      schemaFrom: latest - 1,
      schemaTo: latest,
      appVersion: "0.1.0",
      note: null,
      createdAt: old,
    });
    recordRestorePoint(database.sqlite, {
      bookmark: "undo-first-attempt",
      kind: "undo",
      schemaFrom: latest,
      schemaTo: latest,
      appVersion: "0.1.0",
      note: null,
      createdAt: new Date(Date.parse(old) + 60_000).toISOString(),
    });
    failLatest();
    const { object, storage } = await start(database);
    await object.recoveryRequest({ action: "restore", code }, meta);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
  });
});

describe("a completed update", () => {
  it("marks its restore point completed, so a later start-up error offers none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase();
    const { object } = await start(database);
    expect((await object.call("system.health", undefined, meta)).ok).toBe(true);
    const [point] = listRestorePoints(database.sqlite);
    expect(point).toMatchObject({ kind: "update", bookmark: "bookmark-1" });
    expect(point!.completedAt).toEqual(expect.any(String));

    // Days later, start-up throws with every migration applied: not the update's doing.
    const state = enterRecovery(database.sqlite, new Error("Cannot read properties of undefined"), {
      appVersion: APP_VERSION,
      setupToken: "a-setup-token-123",
    });
    expect(state).toMatchObject({ updateFailed: false, restorePoint: null });
    const later = await start(database);
    // Nothing pending: no new point, and the completed one stays completed.
    expect(later.storage.getCurrentBookmark).not.toHaveBeenCalled();
    expect(listRestorePoints(database.sqlite)).toEqual([point]);
  });

  it("isn't marked completed when a migration throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase();
    MIGRATIONS[last]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
    const { object } = await start(database);
    const [point] = listRestorePoints(database.sqlite);
    expect(point!.completedAt).toBeNull();
    const status = await object.recoveryRequest(
      { action: "status", code: "a-setup-token-123" },
      meta,
    );
    expect(status.body).toMatchObject({ updateFailed: true, restorePoint: { id: point!.id } });
  });
});
