/**
 * Fixes from the onboarding / auth / team QA pass. Each test failed before its fix.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { MIN_PASSWORD_LENGTH } from "../../shared/password-policy";
import { permissionOverrides, ROLE_DEFINITIONS } from "../../shared/roles";
import { validatePasswordPolicy } from "../security/passwords";
import {
  authorizeTeamMemberChange,
  isLastActiveOwner,
  listTeamMembers,
} from "../services/auth-service";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { eventTitle } from "./domain-activity";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return { t, ownerCookie: t.getCookie() };
}

async function invite(app: NonNullable<typeof t>, role: string, email: string, accept = true) {
  const res = await app.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  if (!accept) return { member: res.json.data, cookie: "" };
  const before = app.getCookie();
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  app.setCookie("");
  expect(
    (
      await app.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  const cookie = app.getCookie();
  app.setCookie(before);
  return { member: res.json.data, cookie };
}

describe("expense author", () => {
  // Was a bug: every expense was saved with staffSourceId "1", and the list fell back to the viewer's name.
  it("records the member who logged it and returns their name", async () => {
    const { t, ownerCookie } = await setup();
    const { member, cookie } = await invite(t, "manager", "manager@example.com");
    t.setCookie(cookie);
    const created = (
      await t.request("POST", "/api/resources/expenses", { vendor: "Paper Co", amount: 12 })
    ).json.data;
    expect(created.staffSourceId).toBe(member.userSourceId);
    t.setCookie(ownerCookie);
    const viaDomain = await t.request("POST", "/api/expenses", { vendor: "Ink Co", amount: 3 });
    expect(viaDomain.json.data.staffSourceId).not.toBe(member.userSourceId);
    const rows = (await t.request("GET", "/api/expenses")).json.data as Array<
      Record<string, unknown>
    >;
    expect(rows.find((r) => r.vendor === "Paper Co")?.staff_name).toBe("Casey manager");
    expect(rows.find((r) => r.vendor === "Ink Co")?.staff_name).toBe("Jane Doe");
    const detail = (await t.request("GET", `/api/expenses/${created.sourceId}`)).json.data.expense;
    expect(detail.staff_name).toBe("Casey manager");
  });
});

describe("removing owners", () => {
  // Was a bug: an invited owner couldn't be deleted or archived while another owner was active.
  it("an invited owner can be removed or archived while another owner is active", async () => {
    const { t } = await setup();
    const { member } = await invite(t, "owner", "owner2@example.com", false);
    expect(member.status).toBe("Invited");
    expect(
      (await t.request("PUT", `/api/team-members/${member.userSourceId}`, { status: "Archived" }))
        .status,
    ).toBe(200);
    expect((await t.request("DELETE", `/api/team-members/${member.userSourceId}`)).status).toBe(
      200,
    );
  });

  it("the last active owner still can't be demoted or removed", async () => {
    const { t } = await setup();
    const { member } = await invite(t, "owner", "owner2@example.com", false);
    const owner = listTeamMembers(t.db).find((m) => m.email === TEST_OWNER.email)!;
    const invited = listTeamMembers(t.db).find((m) => m.userSourceId === member.userSourceId)!;
    expect(isLastActiveOwner(t.db, owner)).toBe(true);
    expect(isLastActiveOwner(t.db, invited)).toBe(false);
    expect(authorizeTeamMemberChange(t.db, invited, owner, {}, "delete")).toBe(
      "Cannot delete the last owner",
    );
    expect(authorizeTeamMemberChange(t.db, invited, owner, { role: "admin" })).toMatch(
      /active owner/,
    );
    expect(authorizeTeamMemberChange(t.db, owner, invited, {}, "delete")).toBeNull();
  });
});

describe("invites", () => {
  // Was a bug: an unknown role silently became Employee.
  it("rejects an unknown role with a 400", async () => {
    const { t } = await setup();
    const res = await t.request("POST", "/api/team-members", {
      firstName: "X",
      email: "x@example.com",
      role: "superuser",
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/role/i);
    expect((await t.request("GET", "/api/team-members")).json.data).toHaveLength(1);
  });

  it("an invite without custom permissions stays on the role defaults", async () => {
    const { t } = await setup();
    const { member } = await invite(t, "admin", "admin@example.com", false);
    expect(member.customPermissions).toBeNull();
    expect(member.permissions.capabilities).toEqual(ROLE_DEFINITIONS.admin.capabilities);
  });

  it("permissionOverrides keeps only what differs from the role", () => {
    expect(
      permissionOverrides(
        "admin",
        { ...ROLE_DEFINITIONS.admin.modules },
        { ...ROLE_DEFINITIONS.admin.capabilities },
      ),
    ).toBeNull();
    expect(
      permissionOverrides("employee", { ...ROLE_DEFINITIONS.employee.modules, reports: true }, {}),
    ).toEqual({
      modules: { reports: true },
      capabilities: {},
    });
  });
});

describe("suspending a member", () => {
  // Was a bug: a personal access token worked again after the member was reactivated.
  it("revokes their API tokens", async () => {
    const { t, ownerCookie } = await setup();
    const { member, cookie } = await invite(t, "manager", "manager@example.com");
    t.setCookie(cookie);
    const { token } = (await t.request("POST", "/api/auth/tokens", { name: "laptop" })).json;
    expect(token).toBeTruthy();
    t.setCookie("");
    const bearer = { Authorization: `Bearer ${token}` };
    expect((await t.request("GET", "/api/resources/clients", undefined, bearer)).status).toBe(200);

    t.setCookie(ownerCookie);
    expect(
      (await t.request("PUT", `/api/team-members/${member.userSourceId}`, { status: "Suspended" }))
        .status,
    ).toBe(200);
    expect(
      (await t.request("PUT", `/api/team-members/${member.userSourceId}`, { status: "Active" }))
        .status,
    ).toBe(200);
    t.setCookie("");
    expect((await t.request("GET", "/api/resources/clients", undefined, bearer)).status).toBe(401);
  });
});

describe("generic API strictness", () => {
  // Was a bug: unknown actions answered 200 "Executed invoices.delete".
  it("unknown actions are a 400", async () => {
    const { t } = await setup();
    const inv = (
      await t.request("POST", "/api/resources/invoices", {
        lines: [{ name: "A", qty: 1, unitCost: 5 }],
      })
    ).json.data;
    const res = await t.request(
      "POST",
      `/api/resources/invoices/${inv.sourceId}/actions/delete`,
      {},
    );
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/unknown action/i);
  });

  // Was a bug: /api/resources/foo answered 200 with an empty list.
  it("unknown resource names are a 404", async () => {
    const { t } = await setup();
    for (const name of ["foo", "apiTokens", "sessions"]) {
      expect((await t.request("GET", `/api/resources/${name}`)).status, name).toBe(404);
      expect((await t.request("GET", `/api/resources/${name}/1`)).status, name).toBe(404);
    }
    // Known names still answer, even when empty.
    expect((await t.request("GET", "/api/resources/auditLogs")).status).toBe(200);
    expect((await t.request("GET", "/api/resources/retainers")).status).toBe(200);
  });
});

describe("notifications", () => {
  // Was a bug: titles were raw event names ("auth login") and every sign-in added one.
  it("are human and leave out your own sign-ins and changes", async () => {
    const { t, ownerCookie } = await setup();
    const { cookie } = await invite(t, "admin", "admin@example.com");
    t.setCookie(cookie);
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "globex@example.com",
    });
    await t.request("PUT", "/api/settings/emails", { replyTo: "admin@example.com" });

    t.setCookie(ownerCookie);
    await t.request("POST", "/api/resources/clients", {
      organization: "Mine",
      email: "mine@example.com",
    });
    const items = (await t.request("GET", "/api/notifications")).json.data as Array<{
      type: string;
      title: string;
    }>;
    expect(items.some((i) => i.type === "auth.login")).toBe(false);
    expect(items.find((i) => i.type === "clients.create")?.title).toBe("Client created");
    // Only the admin's client shows up, not the owner's own.
    expect(items.filter((i) => i.type === "clients.create")).toHaveLength(1);
    for (const i of items) expect(i.title).not.toMatch(/^[a-z]+( [a-z_]+)+$/);
  });

  it.each([
    ["auth.login", "Signed in"],
    ["settings.emails.update", "Settings changed: Email"],
    ["manualJournalEntries.create", "Manual journal entry created"],
    ["invoices.mark_sent", "Invoice marked sent"],
    ["auth.password_reset_requested", "Password reset requested"],
    ["team_members.create", "Team member invited"],
    ["auth.invite_accepted", "Invite accepted"],
  ])("%s → %s", (type, title) => {
    expect(eventTitle(type)).toBe(title);
  });
});

describe("password policy", () => {
  // Was a bug: the server accepted 10 characters while every form asked for 12.
  it("the server enforces the same minimum as the forms", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(validatePasswordPolicy("k7#mQ2$vL9p").ok).toBe(false);
    expect(validatePasswordPolicy("k7#mQ2$vL9pw").ok).toBe(true);
  });
});
