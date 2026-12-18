/**
 * Restore points (Cloudflare point-in-time recovery, faked here: it isn't available outside
 * Cloudflare), recovery mode, and Settings → Backups: owner-only, a fresh password (and two-factor
 * code) for everything, the download and the upload.
 */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../../db/client";
import { WORKER_SCHEMA_DDL } from "../../db/d1-adapter";
import { MIGRATIONS, migrateDatabase, schemaStatus } from "../../db/migrations";
import { buildBackupSql, parseBackupSql, restoreBackup } from "../../scripts/lib/backup-file";
import type { ParsedBackup } from "../../scripts/lib/backup-file";
import { resetBackupGrants } from "../ops/backups";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { enterRecovery } from "./recovery";
import type { HoldStore, MigrationHold } from "./recovery";
import {
  configurePitr,
  createUpdateRestorePoint,
  listRestorePoints,
  recordRestorePoint,
} from "./restore-points";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configurePitr(null);
  resetBackupGrants();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

/** A fake of the PITR methods of `ctx.storage`. */
function fakePitr() {
  let n = 0;
  const pitr = {
    restored: [] as string[],
    getCurrentBookmark: vi.fn(async () => `0000${String(++n).padStart(4, "0")}-bookmark`),
    onNextSessionRestoreBookmark: vi.fn(async (bookmark: string) => {
      pitr.restored.push(bookmark);
      return `0000${String(++n).padStart(4, "0")}-undo`;
    }),
  };
  return pitr;
}

function app(options: Parameters<typeof createTestApp>[1] = {}, env = {}) {
  const t = createTestApp(env, options);
  apps.push(t);
  return t;
}

async function setUp(t: TestApp) {
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    ip(),
  );
  expect(res.status).toBe(200);
}

/** A database one version behind, as before an update that brings the newest migration. */
function databaseBeforeUpdate() {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  database.sqlite
    .prepare("DELETE FROM schema_migrations WHERE id = ?")
    .run(schemaStatus(database.sqlite).latest);
  return database;
}

describe("restore points before migrations", () => {
  it("saves one only when migrations are pending on an existing database", async () => {
    const pitr = fakePitr();
    configurePitr(pitr);

    // Up to date: nothing to save.
    const current = createDatabase(":memory:");
    current.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(current.sqlite);
    expect(await createUpdateRestorePoint(current.sqlite, "1.0.0")).toBeNull();
    expect(pitr.getCurrentBookmark).not.toHaveBeenCalled();

    // A new, empty database: nothing to go back to.
    const fresh = createDatabase(":memory:");
    expect(await createUpdateRestorePoint(fresh.sqlite, "1.0.0")).toBeNull();
    expect(pitr.getCurrentBookmark).not.toHaveBeenCalled();

    // Migrations pending: the bookmark is taken before they run.
    const old = databaseBeforeUpdate();
    const point = await createUpdateRestorePoint(old.sqlite, "1.0.0");
    expect(pitr.getCurrentBookmark).toHaveBeenCalledTimes(1);
    expect(point).toMatchObject({
      bookmark: "00000001-bookmark",
      kind: "update",
      // The migration before the last (ids may skip numbers).
      schemaFrom: MIGRATIONS.at(-2)!.id,
      schemaTo: schemaStatus(old.sqlite).latest,
      appVersion: "1.0.0",
    });
    expect(listRestorePoints(old.sqlite)).toHaveLength(1);
    for (const d of [current, fresh, old]) d.sqlite.close();
  });

  it("degrades without PITR (local development) and never throws", async () => {
    const old = databaseBeforeUpdate();
    configurePitr(null);
    expect(await createUpdateRestorePoint(old.sqlite, "1.0.0")).toBeNull();
    configurePitr({
      getCurrentBookmark: async () => {
        throw new Error("PITR is not supported in local development");
      },
      onNextSessionRestoreBookmark: async () => "",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await createUpdateRestorePoint(old.sqlite, "1.0.0")).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(listRestorePoints(old.sqlite)).toEqual([]);
    old.sqlite.close();
  });

  it("isn't part of backups", async () => {
    const t = app({ adminToken: "a-very-long-admin-seed-token" });
    await setUp(t);
    recordRestorePoint(t.sqlite, {
      bookmark: "b1",
      kind: "update",
      schemaFrom: 16,
      schemaTo: 17,
      appVersion: "1.0.0",
      note: null,
      createdAt: new Date().toISOString(),
    });
    const listing = await t.request("GET", "/api/admin/export", undefined, {
      Authorization: "Bearer a-very-long-admin-seed-token",
    });
    expect(listing.json.tables.map((x: { name: string }) => x.name)).not.toContain(
      "restore_points",
    );
  });
});

describe("restore points table", () => {
  it("adds completed_at to a table made before it existed", () => {
    const { sqlite } = createDatabase(":memory:");
    sqlite.exec(
      "CREATE TABLE restore_points (id INTEGER PRIMARY KEY AUTOINCREMENT, bookmark TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, schema_from INTEGER, schema_to INTEGER, app_version TEXT, note TEXT, created_at TEXT NOT NULL)",
    );
    sqlite
      .prepare(
        "INSERT INTO restore_points (bookmark, kind, schema_from, schema_to, created_at) VALUES ('b1', 'update', 1, 2, '2026-12-01T00:00:00Z')",
      )
      .run();
    expect(listRestorePoints(sqlite)).toMatchObject([{ bookmark: "b1", completedAt: null }]);
  });

  it("keeps a completion time when a restore carries the list back", () => {
    const { sqlite } = createDatabase(":memory:");
    const point = {
      bookmark: "b1",
      kind: "update" as const,
      schemaFrom: 1,
      schemaTo: 2,
      appVersion: "1.0.0",
      note: null,
      createdAt: "2026-12-01T00:00:00Z",
    };
    recordRestorePoint(sqlite, point);
    recordRestorePoint(sqlite, { ...point, completedAt: "2026-12-01T00:01:00Z" });
    recordRestorePoint(sqlite, { ...point, completedAt: null });
    expect(listRestorePoints(sqlite)).toMatchObject([{ completedAt: "2026-12-01T00:01:00Z" }]);
  });
});

describe("Settings → Backups: restore points", () => {
  it("restores a point and undoes the restore through the storage API", async () => {
    const pitr = fakePitr();
    configurePitr(pitr);
    const t = app();
    await setUp(t);
    const point = recordRestorePoint(t.sqlite, {
      bookmark: "0000aaaa-before-update",
      kind: "update",
      schemaFrom: 16,
      schemaTo: 17,
      appVersion: "1.0.0",
      note: "Before updating",
      createdAt: new Date().toISOString(),
    })!;

    const status = await t.request("GET", "/api/backups");
    expect(status.status).toBe(200);
    expect(status.json.pitrAvailable).toBe(true);
    expect(status.json.restorePoints).toHaveLength(1);
    // Bookmarks stay on the server.
    expect(JSON.stringify(status.json)).not.toContain("0000aaaa");

    const restored = await t.request(
      "POST",
      "/api/backups/restore-points/restore",
      { id: point.id, password: TEST_OWNER.password },
      ip(),
    );
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(pitr.onNextSessionRestoreBookmark).toHaveBeenCalledWith("0000aaaa-before-update");
    // Then the object restarts (ctx.abort()) and the restarted one gets the list back.
    expect(t.backend.restarts).toBe(1);
    const points = listRestorePoints(t.sqlite);
    const undo = points.find((p) => p.kind === "undo")!;
    expect(undo.bookmark).toBe(await pitr.onNextSessionRestoreBookmark.mock.results[0]!.value);
    const events = t.sqlite
      .prepare("SELECT type FROM app_events WHERE type LIKE 'backup.%'")
      .all() as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toContain("backup.restore_point_restored");

    // "Undo the last restore" restores the bookmark the restore returned.
    const after = await t.request("GET", "/api/backups");
    expect(after.json.undoPointId).toBe(undo.id);
    const undone = await t.request(
      "POST",
      "/api/backups/restore-points/restore",
      { id: undo.id, password: TEST_OWNER.password },
      ip(),
    );
    expect(undone.status).toBe(200);
    expect(pitr.onNextSessionRestoreBookmark).toHaveBeenLastCalledWith(undo.bookmark);
    expect(t.backend.restarts).toBe(2);
  });

  it("answers 501 without PITR and leaves the object running", async () => {
    const t = app();
    await setUp(t);
    const point = recordRestorePoint(t.sqlite, {
      bookmark: "b",
      kind: "update",
      schemaFrom: 16,
      schemaTo: 17,
      appVersion: null,
      note: null,
      createdAt: new Date().toISOString(),
    })!;
    const res = await t.request(
      "POST",
      "/api/backups/restore-points/restore",
      { id: point.id, password: TEST_OWNER.password },
      ip(),
    );
    expect(res.status).toBe(501);
    expect(t.backend.restarts ?? 0).toBe(0);
  });
});

/** RFC 6238 TOTP, as an authenticator app computes it. */
function totp(base32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replaceAll("=", "").toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

async function inviteAdmin(t: TestApp): Promise<string> {
  const owner = t.getCookie();
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: "Admin",
    email: "admin@example.com",
    role: "admin",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  const accepted = await t.request("POST", "/api/auth/reset-password", {
    token,
    password: "admin-password-123",
  });
  expect(accepted.status).toBe(200);
  const cookie = t.getCookie();
  t.setCookie(owner);
  return cookie;
}

/** Every backups endpoint, with the confirmation fields given. */
async function everyEndpoint(t: TestApp, auth: Record<string, unknown>) {
  return {
    authorizeDownload: await t.request(
      "POST",
      "/api/backups/authorize",
      { purpose: "download", ...auth },
      ip(),
    ),
    authorizeRestore: await t.request(
      "POST",
      "/api/backups/authorize",
      { purpose: "restore", ...auth },
      ip(),
    ),
    restorePoint: await t.request(
      "POST",
      "/api/backups/restore-points/restore",
      { id: 1, ...auth },
      ip(),
    ),
  };
}

describe("Settings → Backups: who may use it", { timeout: 20_000 }, () => {
  beforeEach(() => configurePitr(fakePitr()));

  it("is for the owner only (not admins, not API tokens)", async () => {
    const t = app();
    await setUp(t);
    const adminCookie = await inviteAdmin(t);
    const { token } = (await t.request("POST", "/api/auth/tokens", { name: "script" })).json;

    t.setCookie(adminCookie);
    expect((await t.request("GET", "/api/backups")).status).toBe(403);
    for (const res of Object.values(await everyEndpoint(t, { password: "admin-password-123" })))
      expect(res.status).toBe(403);
    const download = await t.request("GET", "/api/backups/download?grant=x");
    expect(download.status).toBe(403);
    expect(
      (await t.request("POST", "/api/backups/restore", { grant: "x", restore: { step: "abort" } }))
        .status,
    ).toBe(403);

    t.setCookie("");
    const bearer = { Authorization: `Bearer ${token}` };
    expect((await t.request("GET", "/api/backups", undefined, bearer)).status).toBe(403);
    expect(
      (
        await t.request(
          "POST",
          "/api/backups/authorize",
          { purpose: "download", password: TEST_OWNER.password },
          bearer,
        )
      ).status,
    ).toBe(403);
    expect((await t.request("GET", "/api/backups")).status).toBe(401);
  });

  it("needs the owner's password on every endpoint, and a grant for downloads and uploads", async () => {
    const t = app();
    await setUp(t);
    recordRestorePoint(t.sqlite, {
      bookmark: "b",
      kind: "update",
      schemaFrom: 16,
      schemaTo: 17,
      appVersion: null,
      note: null,
      createdAt: new Date().toISOString(),
    });
    for (const auth of [{}, { password: "wrong-password" }]) {
      for (const [name, res] of Object.entries(await everyEndpoint(t, auth))) {
        expect(res.status, name).toBe(403);
        expect(res.json.reauth, name).toBe("password");
      }
    }
    expect(t.backend.restarts ?? 0).toBe(0);
    expect((await t.request("GET", "/api/backups/download?grant=made-up")).status).toBe(403);
    expect(
      (
        await t.request("POST", "/api/backups/restore", {
          grant: "made-up",
          restore: { step: "abort" },
        })
      ).status,
    ).toBe(403);
    // A download grant doesn't restore, and starts one download only.
    const grant = (
      await t.request(
        "POST",
        "/api/backups/authorize",
        { purpose: "download", password: TEST_OWNER.password },
        ip(),
      )
    ).json.grant;
    expect(
      (await t.request("POST", "/api/backups/restore", { grant, restore: { step: "abort" } }))
        .status,
    ).toBe(403);
    const first = await t.app.request(
      `https://books.example.com/api/backups/download?grant=${grant}`,
      {
        headers: { Cookie: t.getCookie() },
      },
    );
    expect(first.status).toBe(200);
    await first.text();
    const again = await t.app.request(
      `https://books.example.com/api/backups/download?grant=${grant}`,
      {
        headers: { Cookie: t.getCookie() },
      },
    );
    expect(again.status).toBe(403);
  });

  it("rate-limits the password check", async () => {
    const t = app();
    await setUp(t);
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = (
        await t.request(
          "POST",
          "/api/backups/authorize",
          { purpose: "download", password: "wrong-password" },
          ip(),
        )
      ).status;
    }
    expect(last).toBe(429);
  });

  it("asks for the two-factor code when two-factor is on", async () => {
    const t = app();
    await setUp(t);
    const enabled = await t.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
    const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    expect(
      (await t.request("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) }, ip()))
        .status,
    ).toBe(200);
    recordRestorePoint(t.sqlite, {
      bookmark: "b",
      kind: "update",
      schemaFrom: 16,
      schemaTo: 17,
      appVersion: null,
      note: null,
      createdAt: new Date().toISOString(),
    });
    expect((await t.request("GET", "/api/backups")).json.twoFactorRequired).toBe(true);

    for (const auth of [
      { password: TEST_OWNER.password },
      { password: TEST_OWNER.password, code: "000000" },
    ]) {
      for (const [name, res] of Object.entries(await everyEndpoint(t, auth))) {
        expect(res.status, name).toBe(403);
        expect(res.json.reauth, name).toBe("twoFactor");
      }
    }
    // The right code, but the wrong password, still fails.
    const wrongPassword = await t.request(
      "POST",
      "/api/backups/authorize",
      { purpose: "download", password: "wrong-password", code: totp(secret) },
      ip(),
    );
    expect(wrongPassword.json.reauth).toBe("password");
    const ok = await t.request(
      "POST",
      "/api/backups/authorize",
      { purpose: "download", password: TEST_OWNER.password, code: totp(secret) },
      ip(),
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.grant).toBeTruthy();
  });

  it("accepts a two-factor backup code once, and uses it up", async () => {
    const t = app();
    await setUp(t);
    const enabled = await t.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      ip(),
    );
    const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    const backupCodes: string[] = enabled.json.backupCodes;
    await t.request("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) }, ip());
    const authorize = (code: string) =>
      t.request(
        "POST",
        "/api/backups/authorize",
        { purpose: "download", password: TEST_OWNER.password, code },
        ip(),
      );
    const sessionsBefore = t.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_session").get() as {
      n: number;
    };

    const first = await authorize(backupCodes[0]!);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.grant).toBeTruthy();
    // No new session: the backup code only confirms the signed-in owner.
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM auth_session").get()).toEqual(
      sessionsBefore,
    );

    // Used up, as at sign-in.
    const again = await authorize(backupCodes[0]!);
    expect(again.status).toBe(403);
    expect(again.json.reauth).toBe("twoFactor");
    expect((await authorize("not-a-backup-code")).status).toBe(403);
    // The others still work.
    expect((await authorize(backupCodes[1]!)).status).toBe(200);
  });
});

describe("Settings → Backups: download and upload", { timeout: 30_000 }, () => {
  async function authorize(t: TestApp, purpose: "download" | "restore") {
    const res = await t.request(
      "POST",
      "/api/backups/authorize",
      { purpose, password: TEST_OWNER.password },
      ip(),
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.grant as string;
  }

  it("downloads the same database.sql as the admin export, and restores it into another copy", async () => {
    const TOKEN = "a-very-long-admin-seed-token";
    const source = app({ adminToken: TOKEN });
    await setUp(source);
    expect(
      (
        await source.request("POST", "/api/resources/clients", {
          organization: "O'Brien & Co; Ltd",
        })
      ).status,
    ).toBe(201);

    const grant = await authorize(source, "download");
    const res = await source.app.request(
      `https://books.example.com/api/backups/download?grant=${grant}`,
      { headers: { Cookie: source.getCookie() } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(
      /attachment; filename="freshbos-backup-/,
    );
    const downloaded = await res.text();
    expect(downloaded).toContain("O''Brien & Co; Ltd");
    const events = source.sqlite
      .prepare("SELECT type FROM app_events WHERE type = 'backup.downloaded'")
      .all();
    expect(events).toHaveLength(1);

    // Same file as `pnpm run backup` (/api/admin/export), apart from the first comment line.
    const viaAdmin = await buildBackupSql(
      {
        list: async () =>
          (
            await source.request("GET", "/api/admin/export", undefined, {
              Authorization: `Bearer ${TOKEN}`,
            })
          ).json,
        page: async (table, afterRowid) =>
          (
            await source.request(
              "POST",
              "/api/admin/export",
              { table, afterRowid },
              { Authorization: `Bearer ${TOKEN}` },
            )
          ).json,
      },
      { source: "https://books.example.com" },
    );
    const body = (sql: string) =>
      sql
        .split("\n")
        .filter((l) => !l.startsWith("--"))
        // The activity log gained the download entry in between.
        .filter((l) => !l.includes('"app_events"'))
        .join("\n");
    expect(body(downloaded)).toBe(body(viaAdmin.sql));

    // Upload it into another copy, the way the Settings page does.
    const pitr = fakePitr();
    configurePitr(pitr);
    const target = app();
    await setUp(target);
    const restoreGrant = await authorize(target, "restore");
    const result = await restoreBackup(parseBackupSql(downloaded), async (step) => {
      const r = await target.request("POST", "/api/backups/restore", {
        grant: restoreGrant,
        restore: step,
      });
      if (r.status !== 200) throw new Error(`${r.status}: ${r.json.error}`);
      return r.json;
    });
    expect(result.rows).toBeGreaterThan(0);
    // A restore point was saved before the data was replaced.
    expect(pitr.getCurrentBookmark).toHaveBeenCalledTimes(1);
    expect(listRestorePoints(target.sqlite).map((p) => p.kind)).toEqual(["before_restore"]);
    // The restore signed everyone out; the owner signs in with the backup's password.
    const login = await target.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      ip(),
    );
    expect(login.status).toBe(200);
    const clients = await target.request("GET", "/api/resources/clients");
    expect(JSON.stringify(clients.json)).toContain("O'Brien & Co; Ltd");
    const restoredEvents = target.sqlite
      .prepare("SELECT type FROM app_events WHERE type = 'backup.restored'")
      .all();
    expect(restoredEvents).toHaveLength(1);
  });
});

// Regression tests for #116 (bugs 4 and 5), reported with failing tests by @tommyent.
describe("Settings → Backups: restoring into a copy in use", { timeout: 30_000 }, () => {
  const TOKEN = "a-very-long-admin-seed-token";

  async function authorize(t: TestApp, purpose: "download" | "restore") {
    const res = await t.request(
      "POST",
      "/api/backups/authorize",
      { purpose, password: TEST_OWNER.password },
      ip(),
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.grant as string;
  }

  async function download(t: TestApp) {
    const res = await t.app.request(
      `https://books.example.com/api/backups/download?grant=${await authorize(t, "download")}`,
      { headers: { Cookie: t.getCookie() } },
    );
    expect(res.status).toBe(200);
    return parseBackupSql(await res.text());
  }

  /** Settings → Backups' upload, or `pnpm run restore` (/api/admin/restore). */
  async function upload(t: TestApp, backup: ParsedBackup, via: "settings" | "admin") {
    configurePitr(fakePitr());
    const grant = via === "settings" ? await authorize(t, "restore") : "";
    await restoreBackup(backup, async (step) => {
      const r =
        via === "settings"
          ? await t.request("POST", "/api/backups/restore", { grant, restore: step })
          : await t.request("POST", "/api/admin/restore", step, {
              Authorization: `Bearer ${TOKEN}`,
            });
      if (r.status !== 200) throw new Error(`${r.status}: ${r.json.error}`);
      return r.json;
    });
  }

  it("restores a backup on a copy with a connected MCP app (foreign keys)", async () => {
    const t = app();
    await setUp(t);
    const user = t.sqlite.prepare("SELECT id FROM auth_user LIMIT 1").get() as { id: string };
    const now = Date.now();
    t.sqlite
      .prepare(
        "INSERT INTO oauth_client (id, client_id, user_id, created_at, redirect_uris) VALUES ('c1', 'claude', ?, ?, '[]')",
      )
      .run(user.id, now);
    t.sqlite
      .prepare(
        "INSERT INTO oauth_refresh_token (id, token, client_id, user_id, scopes, created_at) VALUES ('r1', 'rt', 'claude', ?, 'openid', ?)",
      )
      .run(user.id, now);
    t.sqlite
      .prepare(
        "INSERT INTO oauth_access_token (id, token, client_id, user_id, refresh_id, scopes, created_at) VALUES ('a1', 'at', 'claude', ?, 'r1', 'openid', ?)",
      )
      .run(user.id, now);
    await upload(t, await download(t), "settings");
    // Connected apps aren't backed up: the restore disconnects them.
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM oauth_client").get()).toEqual({ n: 0 });
  });

  for (const via of ["settings", "admin"] as const) {
    it(`signs in after restoring another copy's backup (${via} restore)`, async () => {
      const source = app();
      await setUp(source);
      expect(
        (await source.request("POST", "/api/resources/clients", { organization: "Moved Co" }))
          .status,
      ).toBe(201);
      const backup = await download(source);

      const target = app({ adminToken: TOKEN });
      await setUp(target);
      // The owner signed in on the new copy before restoring: Better Auth is cached with its secret.
      const before = await target.request(
        "POST",
        "/api/auth/login",
        { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
        ip(),
      );
      expect(before.status).toBe(200);
      await upload(target, backup, via);

      const login = await target.request(
        "POST",
        "/api/auth/login",
        { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
        ip(),
      );
      expect(login.status).toBe(200);
      const clients = await target.request("GET", "/api/resources/clients");
      expect(clients.status).toBe(200);
      expect(JSON.stringify(clients.json)).toContain("Moved Co");
    });
  }
});

describe("recovery mode", () => {
  function holdStore(): HoldStore & { value: MigrationHold | null } {
    const store = {
      value: null as MigrationHold | null,
      get: async () => store.value,
      put: async (h: MigrationHold) => {
        store.value = h;
      },
      delete: async () => {
        store.value = null;
      },
    };
    return store;
  }

  /** In recovery after an update to the newest migration failed (or, `updating: false`, after a later start-up error). */
  async function inRecovery(
    env: Record<string, unknown> = { setupToken: "a-setup-token-123" },
    { updating = true } = {},
  ) {
    const t = app({}, env);
    await setUp(t);
    const { latest } = schemaStatus(t.sqlite);
    // The update's newest migration threw: it is still pending.
    if (updating) t.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(latest);
    const point = recordRestorePoint(t.sqlite, {
      bookmark: "0000aaaa-before-update",
      kind: "update",
      schemaFrom: latest - 1,
      schemaTo: latest,
      appVersion: "1.0.0",
      note: null,
      createdAt: new Date().toISOString(),
    })!;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.backend.recovery = enterRecovery(t.sqlite, new Error("no such column: widgets.colour"), {
      appVersion: "1.0.0",
      setupToken: (env as { setupToken?: string }).setupToken,
    });
    error.mockRestore();
    warn.mockRestore();
    return { t, point };
  }

  it("answers every API request with 503 and the recovery flag", async () => {
    const { t } = await inRecovery();
    for (const path of ["/api/auth/session", "/api/resources/clients", "/api/backups"]) {
      const res = await t.request("GET", path);
      expect(res.status, path).toBe(503);
      expect(res.json.recovery, path).toBe(true);
    }
    const status = await t.request("GET", "/api/recovery");
    expect(status.json).toMatchObject({ recovery: true, codeKind: "token" });
    // The error isn't shown without the token.
    expect(JSON.stringify(status.json)).not.toContain("widgets");
  });

  it("needs SETUP_TOKEN to see the error or restore", async () => {
    const pitr = fakePitr();
    configurePitr(pitr);
    const { t } = await inRecovery();
    t.backend.hold = holdStore();
    for (const code of [undefined, "", "wrong-token"]) {
      const res = await t.request("POST", "/api/recovery", { action: "restore", code }, ip());
      expect(res.status).toBe(403);
    }
    expect(pitr.onNextSessionRestoreBookmark).not.toHaveBeenCalled();
    const status = await t.request(
      "POST",
      "/api/recovery",
      { action: "status", code: "a-setup-token-123" },
      ip(),
    );
    expect(status.status).toBe(200);
    expect(status.json.error).toContain("no such column: widgets.colour");
    expect(status.json.restorePoint).toMatchObject({
      schemaFrom: schemaStatus(t.sqlite).latest - 1,
      restorable: true,
    });
  });

  it("restores the pre-update point, holds the update back and restarts", async () => {
    const pitr = fakePitr();
    configurePitr(pitr);
    const { t } = await inRecovery();
    const hold = holdStore();
    t.backend.hold = hold;
    const res = await t.request(
      "POST",
      "/api/recovery",
      { action: "restore", code: "a-setup-token-123" },
      ip(),
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(pitr.onNextSessionRestoreBookmark).toHaveBeenCalledWith("0000aaaa-before-update");
    expect(hold.value).toMatchObject({ schemaVersion: schemaStatus(t.sqlite).latest - 1 });
    expect(t.backend.restarts).toBe(1);
    expect(res.json.message).toMatch(/roll the Worker back/i);
  });

  it("offers no restore point when start-up fails with no update pending", async () => {
    const pitr = fakePitr();
    configurePitr(pitr);
    const { t } = await inRecovery(undefined, { updating: false });
    t.backend.hold = holdStore();
    const status = await t.request(
      "POST",
      "/api/recovery",
      { action: "status", code: "a-setup-token-123" },
      ip(),
    );
    expect(status.status).toBe(200);
    expect(status.json).toMatchObject({ updateFailed: false, restorePoint: null });
    expect(status.json.error).toContain("no such column: widgets.colour");
    const res = await t.request(
      "POST",
      "/api/recovery",
      { action: "restore", code: "a-setup-token-123" },
      ip(),
    );
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/This isn't a failed update/);
    expect(res.json.error).toMatch(/roll the Worker back/i);
    expect(res.json.error).toContain(res.json.docsUrl);
    expect(pitr.onNextSessionRestoreBookmark).not.toHaveBeenCalled();
  });

  it("uses a one-time code from the log without SETUP_TOKEN", async () => {
    const { t } = await inRecovery({});
    const code = t.backend.recovery!.code!;
    expect(code).toBeTruthy();
    expect(
      (await t.request("POST", "/api/recovery", { action: "status", code: "nope" }, ip())).status,
    ).toBe(403);
    expect(
      (await t.request("POST", "/api/recovery", { action: "status", code }, ip())).status,
    ).toBe(200);
  });

  it("isn't available when the app is running normally", async () => {
    const t = app({}, { setupToken: "a-setup-token-123" });
    await setUp(t);
    expect((await t.request("GET", "/api/recovery")).json.recovery).toBe(false);
    expect(
      (
        await t.request(
          "POST",
          "/api/recovery",
          { action: "restore", code: "a-setup-token-123" },
          ip(),
        )
      ).status,
    ).toBe(409);
  });
});
