/**
 * End-to-end auth & RBAC checks. Runs the real app in-process against a throwaway
 * in-memory database with its own owner (random password), so it never touches real data.
 * Formerly the `test-auth-and-rbac.ts` script.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { opCaller } from "../server/ops/domain-test-helpers";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";

let t: ReturnType<typeof createTestApp> | undefined;

afterEach(() => {
  t?.close();
  t = undefined;
});

describe("auth & RBAC on an empty database", () => {
  it("runs first-run setup, invites, role limits, last-owner protection and logout", async () => {
    t = createTestApp();
    const owner = { ...TEST_OWNER, password: `pw-${crypto.randomUUID()}` };

    // Fresh install needs setup and refuses anonymous API access.
    expect((await t.request("GET", "/api/setup/status")).json.needsSetup).toBe(true);
    expect((await t.request("GET", "/api/resources/clients")).status).toBe(401);

    // First-run setup creates the owner, signs them in, then locks.
    const setup = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner });
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    expect((await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner })).status).toBe(
      409,
    );

    // Role catalogue.
    const roles = await t.request("GET", "/api/team-members/roles");
    expect(roles.status).toBe(200);
    expect(roles.json.data.length).toBeGreaterThan(0);

    // Invite a contractor (no password until they accept).
    const invite = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: "casey@example.com",
      role: "contractor",
    });
    expect(invite.status).toBe(201);
    expect(invite.json.member.hasPassword).toBe(false);
    const ownerCookie = t.getCookie();

    // Contractor accepts the invite and is limited to time tracking & projects.
    t.setCookie("");
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    // Domain endpoints run as ops (src/server/ops/domain*.ts) behind the same session + RBAC check.
    const callOp = opCaller(t);
    expect(
      (
        await callOp("GET", "/api/resources/timeEntries", "resources.list", {
          resource: "timeEntries",
        })
      ).status,
    ).toBe(200);
    expect(
      (await callOp("GET", "/api/resources/invoices", "resources.list", { resource: "invoices" }))
        .status,
    ).toBe(403);
    expect(
      (await callOp("GET", "/api/reports/profit-loss", "reports.run", { type: "profit-loss" }))
        .status,
    ).toBe(403);
    expect((await t.request("GET", "/api/team-members")).status).toBe(403);

    // Owner promotes the contractor to accountant.
    t.setCookie(ownerCookie);
    const promote = await t.request("PUT", `/api/team-members/${invite.json.member.userSourceId}`, {
      role: "accountant",
    });
    expect(promote.status).toBe(200);
    expect(promote.json.member.level).toBe(50);

    // The last owner cannot be deleted.
    const me = (await t.request("GET", "/api/auth/session")).json.user;
    expect((await t.request("DELETE", `/api/team-members/${me.sourceId}`)).status).toBe(403);

    // Logout revokes the session server-side.
    await t.request("POST", "/api/auth/logout");
    t.setCookie(ownerCookie);
    expect((await t.request("GET", "/api/settings")).status).toBe(401);
  });
});
