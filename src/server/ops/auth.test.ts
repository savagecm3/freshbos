/**
 * The auth lane's endpoints, through the real Start route handlers and the DO ops (see
 * src/server/start-test-harness.ts), against an in-memory database.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const ADMIN_TOKEN = "an-admin-token-for-tests-only";

async function setupOwner(options: { adminToken?: string } = {}) {
  t = createTestApp({}, options);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function inviteMember(role = "employee", email = "sam@example.com") {
  const res = await t!.request("POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Lee",
    email,
    role,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return { member: res.json.member, token: new URL(res.json.inviteUrl).searchParams.get("reset")! };
}

describe("auth endpoints", () => {
  it("serves the session for anonymous and signed-in users without secrets", async () => {
    t = createTestApp();
    const anon = await t.request("GET", "/api/auth/session");
    expect(anon.status).toBe(200);
    expect(anon.json).toEqual({
      ok: true,
      authenticated: false,
      user: null,
      business: null,
      permissions: null,
      needsSetup: true,
    });

    await setupOwner();
    const me = await t!.request("GET", "/api/auth/session");
    expect(me.json).toMatchObject({
      authenticated: true,
      role: "owner",
      needsSetup: false,
      user: { email: TEST_OWNER.email },
    });
    expect(Array.isArray(me.json.roles)).toBe(true);
    expect(JSON.stringify(me.json)).not.toMatch(/scrypt|password_hash|passwordHash/i);
    expect(me.headers.get("cache-control")).toBe("no-store");
    expect(me.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("answers unsupported methods with a JSON 405", async () => {
    t = createTestApp();
    const res = await t.request("GET", "/api/auth/login");
    expect(res.status).toBe(405);
    expect(res.json).toMatchObject({ ok: false, error: "Method not allowed" });
  });

  it("logs in by username or email, sets the cookie and rejects disabled members", async () => {
    await setupOwner();
    const me = (await t!.request("GET", "/api/auth/session")).json.user;
    t!.setCookie("");
    await new Promise((r) => setTimeout(r, 5));
    const before = Date.now();
    const byUsername = await t!.request("POST", "/api/auth/login", {
      username: me.username,
      password: TEST_OWNER.password,
    });
    expect(byUsername.status).toBe(200);
    // Better Auth's session cookie: the token and its signature.
    const setCookie = byUsername.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^freshbos_session=[A-Za-z0-9]+\.[A-Za-z0-9%]+;/);
    for (const attribute of ["Path=/", "HttpOnly", "SameSite=Lax", "Secure"])
      expect(setCookie).toContain(`; ${attribute}`);
    expect(setCookie).toMatch(/; Max-Age=\d+/);
    expect(byUsername.json).toMatchObject({
      ok: true,
      authenticated: true,
      user: { email: TEST_OWNER.email },
    });
    // The response already reflects this sign-in.
    expect(Date.parse(byUsername.json.user.lastLoginAt)).toBeGreaterThanOrEqual(before);

    const { member, token } = await inviteMember();
    const password = "sams-own-password";
    t!.setCookie("");
    expect((await t!.request("POST", "/api/auth/reset-password", { token, password })).status).toBe(
      200,
    );
    const samCookie = t!.getCookie();

    await t!.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: TEST_OWNER.password,
    });
    expect(
      (await t!.request("PUT", `/api/team-members/${member.userSourceId}`, { status: "Suspended" }))
        .status,
    ).toBe(200);
    t!.setCookie("");
    const disabled = await t!.request("POST", "/api/auth/login", {
      identifier: "sam@example.com",
      password,
    });
    expect(disabled.status).toBe(403);
    // Suspending revoked Sam's sessions.
    t!.setCookie(samCookie);
    expect((await t!.request("GET", "/api/auth/session")).json.authenticated).toBe(false);
  });

  it("logout clears the cookie and revokes the session", async () => {
    await setupOwner();
    const cookie = t!.getCookie();
    const out = await t!.request("POST", "/api/auth/logout");
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ ok: true, authenticated: false });
    expect(out.headers.get("set-cookie")).toMatch(/^freshbos_session=; .*Max-Age=0/);
    t!.setCookie(cookie);
    expect((await t!.request("GET", "/api/team-members")).status).toBe(401);
  });

  it("checks and accepts invite links once, including the verify-token alias", async () => {
    await setupOwner();
    const { token } = await inviteMember("contractor");
    t!.setCookie("");
    const peek = await t!.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(token)}`,
    );
    expect(peek.json).toEqual({
      ok: true,
      valid: true,
      purpose: "invite",
      email: "sam@example.com",
      firstName: "Sam",
    });
    const badPeek = await t!.request("GET", "/api/auth/reset-password?token=nope");
    expect(badPeek.status).toBe(400);
    expect(badPeek.json).toMatchObject({ ok: false, valid: false });

    expect(
      (await t!.request("POST", "/api/auth/verify-token", { token, password: "1234" })).status,
    ).toBe(400);
    const accepted = await t!.request("POST", "/api/auth/verify-token", {
      token,
      newPassword: "contractor-password",
    });
    expect(accepted.status).toBe(200);
    expect(accepted.json).toMatchObject({
      authenticated: true,
      user: { email: "sam@example.com", status: "Active" },
    });
    expect(
      (
        await t!.request("POST", "/api/auth/reset-password", {
          token,
          password: "contractor-password-2",
        })
      ).status,
    ).toBe(400);
  });

  it("magic-link is the same generic forgot-password flow", async () => {
    await setupOwner();
    t!.setCookie("");
    expect((await t!.request("POST", "/api/auth/magic-link", {})).status).toBe(400);
    const res = await t!.request("POST", "/api/auth/magic-link", { email: TEST_OWNER.email });
    expect(res.status).toBe(503);
    expect(res.json.error).toMatch(/Email is not configured/);
  });

  it("profile updates need the current password to change email or password", async () => {
    await setupOwner();
    const named = await t!.request("PUT", "/api/auth/profile", {
      firstName: "Janet",
      jobTitle: "Founder",
      role: "owner",
      level: 999,
    });
    expect(named.status).toBe(200);
    expect(named.json.user).toMatchObject({ firstName: "Janet", jobTitle: "Founder" });
    expect(named.json.data).toEqual(named.json.user);

    expect(
      (await t!.request("POST", "/api/auth/profile", { timezone: "Mars/Olympus" })).status,
    ).toBe(400);
    const noPw = await t!.request("POST", "/api/auth/profile", { email: "new@example.com" });
    expect(noPw.status).toBe(400);
    const withPw = await t!.request("POST", "/api/auth/profile", {
      email: "New@Example.com",
      currentPassword: TEST_OWNER.password,
    });
    expect(withPw.status).toBe(200);
    expect(withPw.json.user.email).toBe("new@example.com");
  });
});

describe("team member endpoints", () => {
  it("lists, reads, edits permissions, re-invites and deletes members", async () => {
    await setupOwner();
    const roles = await t!.request("GET", "/api/team-members/roles");
    expect(roles.json).toMatchObject({ ok: true });
    expect(roles.json.modules.length).toBeGreaterThan(0);

    const { member } = await inviteMember("employee");
    const list = await t!.request("GET", "/api/team-members");
    expect(list.json.data).toHaveLength(2);
    expect(JSON.stringify(list.json)).not.toMatch(/scrypt|passwordHash/i);

    const one = await t!.request(
      "GET",
      `/api/team-members/${encodeURIComponent("SAM@example.com")}`,
    );
    expect(one.json.data.userSourceId).toBe(member.userSourceId);
    expect((await t!.request("GET", "/api/team-members/nobody")).status).toBe(404);

    const perms = await t!.request("PUT", `/api/team-members/${member.userSourceId}/permissions`, {
      customPermissions: { modules: { reports: true } },
    });
    expect(perms.status).toBe(200);
    expect(perms.json.permissions.modules.reports).toBe(true);
    const reset = await t!.request("POST", `/api/team-members/${member.userSourceId}/permissions`, {
      resetToDefault: true,
    });
    expect(reset.status).toBe(200);

    const again = await t!.request("POST", `/api/team-members/${member.userSourceId}/invite`);
    expect(again.json).toMatchObject({ ok: true, emailSent: false });
    expect(again.json.inviteUrl).toMatch(
      /^https:\/\/books\.example\.com\/login\?reset=.+&invite=1$/,
    );

    // Without email configured a staff-sent reset is refused, not faked.
    const pwReset = await t!.request(
      "POST",
      `/api/team-members/${member.userSourceId}/reset-password`,
    );
    expect(pwReset.status).toBe(503);

    expect((await t!.request("DELETE", `/api/team-members/${member.userSourceId}`)).json).toEqual({
      ok: true,
    });
    expect((await t!.request("GET", "/api/team-members")).json.data).toHaveLength(1);
  });

  it("enforces role limits for non-owners", async () => {
    await setupOwner();
    const { member, token } = await inviteMember("admin", "ada@example.com");
    const ownerCookie = t!.getCookie();
    t!.setCookie("");
    expect(
      (await t!.request("POST", "/api/auth/reset-password", { token, password: "admins-password" }))
        .status,
    ).toBe(200);

    expect(
      (
        await t!.request("POST", "/api/team-members", {
          firstName: "O",
          email: "o@example.com",
          role: "owner",
        })
      ).status,
    ).toBe(403);
    const owner = (await t!.request("GET", "/api/team-members")).json.data.find(
      (m: { role: string }) => m.role === "owner",
    );
    expect(
      (await t!.request("POST", `/api/team-members/${owner.userSourceId}/reset-password`)).status,
    ).toBe(403);
    expect(
      (await t!.request("PUT", `/api/team-members/${owner.userSourceId}`, { role: "employee" }))
        .status,
    ).toBe(403);

    t!.setCookie(ownerCookie);
    expect(
      (await t!.request("PUT", `/api/team-members/${member.userSourceId}`, { role: "employee" }))
        .status,
    ).toBe(200);
  });
});

describe("settings and business endpoints", () => {
  it("reads and writes settings sections without exposing secrets", async () => {
    await setupOwner();
    const all = await t!.request("GET", "/api/settings");
    expect(all.json.emails.configured).toBe(false);
    expect(all.json.payments.stripeConfigured).toBe(false);

    expect((await t!.request("GET", "/api/settings/__proto__")).json).toEqual({});
    expect((await t!.request("PUT", "/api/settings/nope", { a: 1 })).status).toBe(400);
    expect(
      (await t!.request("PUT", "/api/settings/finance", { defaultCurrency: "US1" })).status,
    ).toBe(400);
    expect(
      (await t!.request("PUT", "/api/settings/business", { timezone: "Nope/Nope" })).status,
    ).toBe(400);
    expect((await t!.request("PUT", "/api/settings/business", "a string")).status).toBe(400);

    const saved = await t!.request("PUT", "/api/settings/emails", {
      smtpHost: "smtp.example.com",
      smtpPass: "very-secret-value",
    });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.json)).not.toContain("very-secret-value");
    const section = await t!.request("GET", "/api/settings/emails");
    expect(section.json).toMatchObject({
      smtpHost: "smtp.example.com",
      smtpPass: "",
      smtpPassSet: true,
    });
  });

  it("updates the business profile (admins only) and lists the business", async () => {
    await setupOwner();
    const updated = await t!.request("PUT", "/api/business-profile", {
      name: "Acme Two",
      currency: "eur",
    });
    expect(updated.status).toBe(200);
    expect(updated.json).toMatchObject({ name: "Acme Two" });
    expect((await t!.request("PUT", "/api/business-profile", { currency: "XX1" })).status).toBe(
      400,
    );

    const biz = await t!.request("GET", "/api/businesses");
    expect(biz.json).toMatchObject({
      ok: true,
      data: [{ name: "Acme Two" }],
      activeBusiness: { name: "Acme Two" },
    });

    const { token } = await inviteMember("employee");
    t!.setCookie("");
    await t!.request("POST", "/api/auth/reset-password", { token, password: "employee-password" });
    expect((await t!.request("GET", "/api/businesses")).status).toBe(200);
    expect((await t!.request("PUT", "/api/business-profile", { name: "Hacked" })).status).toBe(403);
  });
});

describe("admin set-password", () => {
  it("does not exist without ADMIN_SEED_TOKEN", async () => {
    await setupOwner();
    const res = await t!.request(
      "POST",
      "/api/admin/set-password",
      { identifier: TEST_OWNER.email, password: "x".repeat(12) },
      {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
      },
    );
    expect(res.status).toBe(404);
    // A malformed body without a token is still a 404/401, never a validation error.
    expect((await t!.request("POST", "/api/admin/set-password", { identifier: 5 })).status).toBe(
      404,
    );
  });

  it("sets a password with the admin token and signs the user out everywhere", async () => {
    await setupOwner({ adminToken: ADMIN_TOKEN });
    const ownerCookie = t!.getCookie();
    t!.setCookie("");
    const body = { identifier: TEST_OWNER.email, password: "a-brand-new-password" };
    expect(
      (await t!.request("POST", "/api/admin/set-password", body, { Authorization: "Bearer wrong" }))
        .status,
    ).toBe(401);
    expect((await t!.request("POST", "/api/admin/set-password", body)).status).toBe(401);
    expect((await t!.request("POST", "/api/admin/set-password", { identifier: 5 })).status).toBe(
      401,
    );
    const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };
    expect(
      (await t!.request("POST", "/api/admin/set-password", { ...body, password: "short" }, auth))
        .status,
    ).toBe(400);
    expect(
      (
        await t!.request(
          "POST",
          "/api/admin/set-password",
          { ...body, identifier: "nobody@example.com" },
          auth,
        )
      ).status,
    ).toBe(404);

    const ok = await t!.request("POST", "/api/admin/set-password", body, auth);
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, email: TEST_OWNER.email });

    t!.setCookie(ownerCookie);
    expect((await t!.request("GET", "/api/auth/session")).json.authenticated).toBe(false);
    t!.setCookie("");
    expect(
      (
        await t!.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: TEST_OWNER.password,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await t!.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: body.password,
        })
      ).status,
    ).toBe(200);
  });
});
