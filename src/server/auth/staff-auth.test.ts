/**
 * Staff sign-in on Better Auth: passwords from before the move keep working, sessions are Better
 * Auth sessions, roles and statuses are still Freshbos's, and two-factor authentication (TOTP and
 * backup codes) guards sign-in.
 */
import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { hashPassword, sha256Hex } from "../security/passwords";
import { ensureAuthTables } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `192.0.2.${(ipCounter++ % 250) + 1}` });

async function setupOwner() {
  t = createTestApp();
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    ip(),
  );
  expect(res.status).toBe(200);
  return t;
}

function ownerId(app: App): string {
  return (
    app.sqlite.prepare("SELECT id FROM auth_user WHERE email = ?").get(TEST_OWNER.email) as {
      id: string;
    }
  ).id;
}

async function login(app: App, password = TEST_OWNER.password) {
  return app.request(
    "POST",
    "/api/auth/login",
    { identifier: TEST_OWNER.email, password },
    { ...ip(), Origin: "https://books.example.com" },
  );
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 seconds), as authenticator apps compute it. */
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

describe("staff sign-in on Better Auth", () => {
  it("signs in with a password stored before the move to Better Auth", async () => {
    const app = await setupOwner();
    const id = ownerId(app);
    // An older install: the password lives in auth_credentials, Better Auth has none yet.
    app.sqlite.prepare("DELETE FROM auth_account WHERE user_id = ?").run(id);
    app.sqlite
      .prepare(
        "INSERT OR REPLACE INTO auth_credentials (user_source_id, password_hash, updated_at) VALUES (?, ?, ?)",
      )
      .run(id, hashPassword("an-older-password-1"), new Date().toISOString());
    ensureAuthTables(app.sqlite); // startup copies it across
    app.setCookie("");
    expect((await login(app, "an-older-password-1")).status).toBe(200);
    expect((await app.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
  });

  it("upgrades a legacy SHA-256 password on sign-in", async () => {
    const app = await setupOwner();
    const id = ownerId(app);
    const salt = "s9";
    const hex = createHash("sha256").update(`${salt}:legacy-pass-42:freshbos-v1`).digest("hex");
    app.sqlite
      .prepare("UPDATE auth_account SET password = ? WHERE user_id = ?")
      .run(`legacy-sha256$${salt}$${hex}`, id);
    app.setCookie("");
    expect((await login(app, "legacy-pass-42")).status).toBe(200);
    const stored = app.sqlite
      .prepare("SELECT password FROM auth_account WHERE user_id = ?")
      .get(id) as { password: string };
    expect(stored.password.startsWith("scrypt$")).toBe(true);
  });

  it("refuses wrong passwords and disabled members, and doesn't accept old sessions", async () => {
    const app = await setupOwner();
    app.setCookie("");
    expect((await login(app, "not-the-password")).status).toBe(401);
    // A session from before the move (the old auth_sessions table) no longer signs anyone in.
    const oldToken = "x".repeat(43);
    app.sqlite
      .prepare(
        "INSERT INTO auth_sessions (id_hash, user_source_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(
        sha256Hex(oldToken),
        "anyone",
        new Date().toISOString(),
        new Date(Date.now() + 86_400_000).toISOString(),
      );
    app.setCookie(`freshbos_session=${oldToken}`);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
  });

  it("rejects a session cookie with a forged signature", async () => {
    const app = await setupOwner();
    const cookie = app.getCookie();
    const value = /freshbos_session=([^;]+)/.exec(cookie)![1]!;
    const token = decodeURIComponent(value).split(".")[0];
    app.setCookie(
      `freshbos_session=${encodeURIComponent(`${token}.${Buffer.alloc(32).toString("base64")}`)}`,
    );
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
    app.setCookie(cookie);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);
  });

  it("logs out by deleting the Better Auth session", async () => {
    const app = await setupOwner();
    const cookie = app.getCookie();
    expect((await app.request("POST", "/api/auth/logout", {})).status).toBe(200);
    app.setCookie(cookie);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
  });
});

describe("two-factor authentication", () => {
  async function enableTwoFactor(app: App) {
    const enabled = await app.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
    const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    const backupCodes: string[] = enabled.json.backupCodes;
    expect(backupCodes.length).toBeGreaterThan(5);
    // Not on until the first code is confirmed.
    expect(
      (app.sqlite.prepare("SELECT two_factor_enabled FROM auth_user").get() as any)
        .two_factor_enabled,
    ).toBeFalsy();
    const confirmed = await app.request(
      "POST",
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      ip(),
    );
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
    return { secret, backupCodes };
  }

  it("asks for a code after the password, and accepts the authenticator code", async () => {
    const app = await setupOwner();
    const { secret } = await enableTwoFactor(app);
    // The secret isn't kept in plain text.
    const stored = app.sqlite.prepare("SELECT secret FROM auth_two_factor").get() as {
      secret: string;
    };
    expect(stored.secret).not.toContain(secret);

    app.setCookie("");
    const first = await login(app);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ twoFactorRequired: true, authenticated: false });
    // The password alone signs nobody in.
    expect(app.getCookie()).not.toContain("freshbos_session=");
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);

    const wrong = await app.request(
      "POST",
      "/api/auth/two-factor/verify-totp",
      { code: "000000" },
      ip(),
    );
    expect(wrong.status).not.toBe(200);
    const ok = await app.request(
      "POST",
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      ip(),
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);
    expect((await app.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
  });

  it("accepts each backup code once", async () => {
    const app = await setupOwner();
    const { backupCodes } = await enableTwoFactor(app);
    app.setCookie("");
    await login(app);
    const ok = await app.request(
      "POST",
      "/api/auth/two-factor/verify-backup-code",
      { code: backupCodes[0] },
      ip(),
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);

    app.setCookie("");
    await login(app);
    const reused = await app.request(
      "POST",
      "/api/auth/two-factor/verify-backup-code",
      { code: backupCodes[0] },
      ip(),
    );
    expect(reused.status).not.toBe(200);
  });

  it("can't be skipped with a password reset link", async () => {
    const app = await setupOwner();
    await enableTwoFactor(app);
    const id = ownerId(app);
    const { createUserToken } = await import("../services/auth-store");
    const { token } = createUserToken(app.sqlite, id, "reset");
    app.setCookie("");
    const reset = await app.request("POST", "/api/auth/reset-password", {
      token,
      password: "a-brand-new-password-7",
    });
    expect(reset.status).toBe(200);
    expect(reset.json.authenticated).toBe(false);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
    const next = await login(app, "a-brand-new-password-7");
    expect(next.json.twoFactorRequired).toBe(true);
  });

  it("is turned off with the password", async () => {
    const app = await setupOwner();
    await enableTwoFactor(app);
    const off = await app.request(
      "POST",
      "/api/auth/two-factor/disable",
      { password: TEST_OWNER.password },
      ip(),
    );
    expect(off.status).toBe(200);
    app.setCookie("");
    const signIn = await login(app);
    expect(signIn.json.authenticated).toBe(true);
  });
});
