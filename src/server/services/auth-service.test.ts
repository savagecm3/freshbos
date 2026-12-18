import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { eq } from "drizzle-orm";
import { memberships, users } from "../../db/schema";
import {
  hashPassword,
  validatePasswordPolicy,
  verifyLegacySha256Password,
  verifyPasswordHash,
} from "../security/passwords";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  ROLE_DEFINITIONS,
  authorizeTeamMemberChange,
  checkApiEndpointPermission,
  createTeamMemberRecord,
  deleteTeamMemberRecord,
  findLoginMember,
  findTeamMemberByIdentifier,
  listTeamMembers,
  normalizeRoleName,
  parseSessionTokenFromHeaders,
  resolveMemberPermissions,
  updateTeamMemberRecord,
} from "./auth-service";
import {
  createSession,
  ensureAuthTables,
  getSession,
  revokeUserSessions,
  setPassword,
  verifyPassword,
} from "./auth-store";
import { createHash } from "node:crypto";

let sqlite: ReturnType<typeof createDatabase>["sqlite"] | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function setup() {
  const database = createDatabase(":memory:");
  sqlite = database.sqlite;
  sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(sqlite);
  ensureAuthTables(sqlite);
  return database;
}

describe("passwords", () => {
  it("hashes with scrypt and verifies in constant time", () => {
    const hash = hashPassword("super-secret-pass");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(verifyPasswordHash("super-secret-pass", hash)).toBe(true);
    expect(verifyPasswordHash("wrong-password", hash)).toBe(false);
    expect(hashPassword("super-secret-pass")).not.toBe(hash); // random salt
  });

  it("enforces a minimum length and rejects known default passwords", () => {
    expect(validatePasswordPolicy("short").ok).toBe(false);
    expect(validatePasswordPolicy("password123").ok).toBe(false);
    expect(validatePasswordPolicy(undefined).ok).toBe(false);
    expect(validatePasswordPolicy("a-long-enough-passphrase").ok).toBe(true);
  });

  it("verifies legacy sha256 hashes so they can be upgraded", () => {
    const salt = "abc";
    const hex = createHash("sha256").update(`${salt}:legacy-pass-1:freshbos-v1`).digest("hex");
    expect(verifyLegacySha256Password("legacy-pass-1", salt, hex)).toBe(true);
    expect(verifyLegacySha256Password("nope", salt, hex)).toBe(false);
  });
});

describe("auth-store", () => {
  it("creates, looks up and revokes server-side sessions", () => {
    const { db, sqlite: s } = setup();
    db.insert(users).values({ sourceId: "user-1", email: "c@example.com", rawJson: {} }).run();
    const { token } = createSession(s, "user-1");
    expect(token.length).toBeGreaterThan(30);
    expect(getSession(s, token)?.userSourceId).toBe("user-1");
    expect(getSession(s, `${token}x`)).toBeNull();
    revokeUserSessions(s, "user-1");
    expect(getSession(s, token)).toBeNull();
  });

  it("migrates legacy credentials out of users.raw_json and drops the old default password", () => {
    const { db, sqlite: s } = setup();
    const legacy = (pw: string, salt: string) =>
      createHash("sha256").update(`${salt}:${pw}:freshbos-v1`).digest("hex");
    db.insert(users)
      .values({
        sourceId: "u-default",
        email: "a@example.com",
        rawJson: { passwordSalt: "s1", passwordHash: legacy("password123", "s1") },
      })
      .run();
    db.insert(users)
      .values({
        sourceId: "u-custom",
        email: "b@example.com",
        rawJson: {
          passwordSalt: "s2",
          passwordHash: legacy("my-own-pass-99", "s2"),
          magicToken: "t",
        },
      })
      .run();
    ensureAuthTables(s);

    const rows = db.select().from(users).all();
    for (const r of rows) {
      const raw = r.rawJson as Record<string, unknown>;
      expect(raw.passwordHash).toBeUndefined();
      expect(raw.passwordSalt).toBeUndefined();
      expect(raw.magicToken).toBeUndefined();
    }
    expect(verifyPassword(s, "u-default", "password123")).toBe(false);
    expect(verifyPassword(s, "u-custom", "my-own-pass-99")).toBe(true);
    // Copied into Better Auth's credential, and upgraded to scrypt on first successful login
    const stored = s
      .prepare("SELECT password FROM auth_account WHERE user_id = ? AND provider_id = 'credential'")
      .get("u-custom") as { password: string };
    expect(stored.password.startsWith("scrypt$")).toBe(true);
  });
});

describe("auth-service", () => {
  it("defines 6 role levels with module & capability matrices", () => {
    expect(Object.keys(ROLE_DEFINITIONS)).toEqual([
      "owner",
      "admin",
      "manager",
      "accountant",
      "employee",
      "contractor",
    ]);
    expect(ALL_MODULE_KEYS).toHaveLength(17);
    expect(ALL_CAPABILITY_KEYS).toHaveLength(13);
    const ownerPerms = resolveMemberPermissions("Owner");
    expect(Object.values(ownerPerms.modules).every(Boolean)).toBe(true);
    const contractorPerms = resolveMemberPermissions("Contractor");
    expect(contractorPerms.modules.invoices).toBe(false);
  });

  it("never lets custom overrides change the level", () => {
    const perms = resolveMemberPermissions("admin", { level: 100, modules: { reports: true } });
    expect(perms.level).toBe(80);
    expect(perms.role).toBe("admin");
    expect(checkApiEndpointPermission("GET", "/api/admin/set-password", perms).allowed).toBe(false);
  });

  it("reads tokens only from the freshbos_session cookie or a bearer header", () => {
    expect(parseSessionTokenFromHeaders({ cookie: "a=1; freshbos_session=abc" })).toBe("abc");
    expect(parseSessionTokenFromHeaders({ authorization: "Bearer xyz" })).toBe("xyz");
    expect(parseSessionTokenFromHeaders({ cookie: "fb_session=old" })).toBeNull();
  });

  it("creates invited members without a password and protects the last owner", () => {
    const { db, sqlite: s } = setup();
    const owner = createTeamMemberRecord(
      db,
      { firstName: "Jane", lastName: "Doe", email: "jane@example.com", role: "owner" },
      { status: "Active", allowOwner: true },
    );
    setPassword(s, owner.userSourceId, "correct-horse-battery");
    const admin = createTeamMemberRecord(
      db,
      { firstName: "Sam", email: "sam@example.com", role: "admin" },
      { status: "Active" },
    );
    const employee = createTeamMemberRecord(db, {
      firstName: "Lee",
      email: "lee@example.com",
      role: "employee",
    });

    expect(employee.status).toBe("Invited");
    expect(employee.hasPassword).toBe(false);
    expect(() => createTeamMemberRecord(db, { firstName: "X", email: "lee@example.com" })).toThrow(
      /already exists/,
    );
    expect(() => createTeamMemberRecord(db, { firstName: "X" })).toThrow(/email/);

    // Non-owners cannot create owners
    const sneaky = createTeamMemberRecord(db, {
      firstName: "Max",
      email: "max@example.com",
      role: "owner",
    });
    expect(sneaky.role).toBe("admin");

    // Login lookup: email or username only, not full name
    expect(findLoginMember(db, "JANE@example.com")?.userSourceId).toBe(owner.userSourceId);
    expect(findLoginMember(db, "Jane Doe")).toBeNull();

    // An import can add a password-less copy of a member (same email): sign-in still finds the
    // member with a password instead of refusing as ambiguous.
    const businessSourceId = db
      .select()
      .from(memberships)
      .all()
      .find((m) => m.userSourceId === owner.userSourceId)!.businessSourceId;
    db.insert(users)
      .values({
        sourceId: "imported-dup",
        firstName: "Jane",
        email: "jane@example.com",
        rawJson: {},
      })
      .run();
    db.insert(memberships)
      .values({
        userSourceId: "imported-dup",
        businessSourceId,
        role: "admin",
        active: true,
        rawJson: {},
      })
      .run();
    expect(findLoginMember(db, "jane@example.com")?.userSourceId).toBe(owner.userSourceId);
    // Two copies that can both sign in: still ambiguous.
    setPassword(s, "imported-dup", "another-long-password");
    expect(findLoginMember(db, "jane@example.com")).toBeNull();
    db.delete(memberships).where(eq(memberships.userSourceId, "imported-dup")).run();
    db.delete(users).where(eq(users.sourceId, "imported-dup")).run();

    // Admin cannot demote, suspend or edit the owner; cannot set passwords; cannot change own role
    expect(authorizeTeamMemberChange(db, admin, owner, { role: "employee" })).toMatch(/owner/i);
    expect(authorizeTeamMemberChange(db, admin, owner, { status: "Suspended" })).toMatch(/owner/i);
    expect(authorizeTeamMemberChange(db, admin, employee, { password: "x" })).toMatch(/Passwords/);
    expect(authorizeTeamMemberChange(db, admin, admin, { role: "owner" })).toBeTruthy();
    expect(
      authorizeTeamMemberChange(db, admin, admin, {
        customPermissions: { modules: { banking: true } },
      }),
    ).toMatch(/own/);
    expect(authorizeTeamMemberChange(db, admin, employee, { role: "manager" })).toBeNull();

    // The only owner cannot demote themselves or be deleted
    expect(authorizeTeamMemberChange(db, owner, owner, { status: "Suspended" })).toBeTruthy();
    expect(() => deleteTeamMemberRecord(db, owner.userSourceId)).toThrow(/last owner/);

    // Overrides are clamped to the editor's own permissions
    const manager = resolveMemberPermissions("manager");
    const updated = updateTeamMemberRecord(
      db,
      employee.userSourceId,
      { customPermissions: { modules: { banking: true, reports: true } } },
      { ceiling: manager },
    );
    expect(updated.permissions.modules.banking).toBe(false);
    expect(updated.permissions.modules.reports).toBe(true);

    deleteTeamMemberRecord(db, employee.userSourceId);
    expect(findTeamMemberByIdentifier(db, "lee@example.com")).toBeNull();
    expect(listTeamMembers(db).length).toBe(3);
  });

  it("denies unlisted endpoints and identity tables by default", () => {
    const owner = resolveMemberPermissions("owner");
    const admin = resolveMemberPermissions("admin");
    const contractor = resolveMemberPermissions("contractor");
    const accountant = resolveMemberPermissions("accountant");

    expect(normalizeRoleName("Bookkeeper")).toBe("accountant");
    expect(checkApiEndpointPermission("GET", "/api/resources/users", owner).allowed).toBe(false);
    expect(
      checkApiEndpointPermission("GET", "/api/resources/businessSettings", admin).allowed,
    ).toBe(false);
    expect(checkApiEndpointPermission("GET", "/api/emails", contractor).allowed).toBe(false);
    expect(checkApiEndpointPermission("GET", "/api/files", contractor).allowed).toBe(false);
    expect(checkApiEndpointPermission("GET", "/api/dashboard", contractor).allowed).toBe(false);
    expect(checkApiEndpointPermission("GET", "/api/something-new", contractor).allowed).toBe(false);
    expect(checkApiEndpointPermission("GET", "/api/something-new", admin).allowed).toBe(true);
    expect(checkApiEndpointPermission("GET", "/api/team-members", accountant).allowed).toBe(false);
    expect(
      checkApiEndpointPermission("GET", "/api/resources/timeEntries", contractor).allowed,
    ).toBe(true);
    expect(checkApiEndpointPermission("POST", "/api/resources/invoices", accountant).allowed).toBe(
      false,
    );
    expect(checkApiEndpointPermission("PUT", "/api/settings/emails", accountant).allowed).toBe(
      false,
    );
    expect(checkApiEndpointPermission("DELETE", "/api/resources/invoices/1", owner).allowed).toBe(
      true,
    );
  });
});
