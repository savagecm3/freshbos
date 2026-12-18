/**
 * Team members and roles (RBAC): the /api/team-members/* endpoints.
 *
 * The coarse check (module + "may mutate team members") runs in executeOp through
 * checkApiEndpointPermission. Each op then checks the specific capability and the role rules
 * (nobody assigns a role above their own, only owners touch owners, the last owner stays).
 */
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import type { AuthInfo } from "../app-context";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  ROLE_DEFINITIONS,
  authorizeTeamMemberChange,
  createTeamMemberRecord,
  deleteTeamMemberRecord,
  findTeamMemberByIdentifier,
  listTeamMembers,
  normalizeRoleName,
  parseRoleName,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { ResolvedPermissions, TeamMemberRecord } from "../services/auth-service";
import {
  createUserToken,
  deleteUserAuthData,
  revokeUserApiTokens,
  revokeUserSessions,
} from "../services/auth-store";
import { EmailNotConfiguredError, isEmailConfigured, sendEmail } from "../services/email-service";
import { stopRecurringExpensesOf } from "../recurring/recurring-expenses";
import { getBusinessProfile } from "../settings-store";
import { emailLinkBase, INACTIVE_STATUSES } from "./session";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

type Capability = keyof ResolvedPermissions["capabilities"];

/** Any JSON object. The services sanitize and allowlist the fields they use. */
export const JsonObject = z.record(z.string(), z.unknown());

export const MemberIdInput = z.object({ sourceId: z.string().trim().min(1).max(200) });
export const MemberBodyInput = MemberIdInput.extend({ body: JsonObject.default({}) });

function requireCapability(ctx: OpContext, capability: Capability, message: string): AuthInfo {
  const auth = ctx.session!;
  if (!auth.member.permissions.capabilities[capability]) throw new OpError(403, message);
  return auth;
}

/** 400 for a role that isn't one (instead of quietly making the member an employee). */
function assertValidRole(value: unknown): void {
  if (value === undefined || value === null || value === "") return;
  if (!parseRoleName(value)) {
    throw new OpError(
      400,
      `Unknown role '${String(value).slice(0, 40)}'. Use one of: ${Object.keys(ROLE_DEFINITIONS).join(", ")}`,
    );
  }
}

function findMember(ctx: OpContext, sourceId: string): TeamMemberRecord {
  const found = findTeamMemberByIdentifier(ctx.db, sourceId);
  if (!found) throw new OpError(404, "Team member not found");
  return found.member;
}

/** Owners may grant anything; everyone else is capped at their own permissions. */
const ceilingFor = (auth: AuthInfo) =>
  auth.member.role === "owner" ? null : auth.member.permissions;

/** Service errors (validation, duplicate email, last owner) are the caller's problem: 400. */
function asBadRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof OpError) throw err;
    throw new OpError(400, err instanceof Error ? err.message : String(err));
  }
}

/** Creates a one-time invite link and emails it when email is configured. The link is also returned to the inviter. */
async function sendInvite(ctx: OpContext, inviter: TeamMemberRecord, member: TeamMemberRecord) {
  const { token } = createUserToken(ctx.sqlite, member.userSourceId, "invite");
  const base = emailLinkBase(ctx.env, ctx.request, true)!;
  const inviteUrl = `${base}/login?reset=${encodeURIComponent(token)}&invite=1`;
  let emailSent = false;
  let emailError: string | null = null;
  if (isEmailConfigured(ctx.db)) {
    const businessName = getBusinessProfile(ctx.db).name;
    try {
      await sendEmail(ctx.db, {
        entityType: "team_invite",
        entitySourceId: member.sourceId,
        toEmail: member.email,
        subject: `${inviter.fullName || "A teammate"} invited you to ${businessName || APP_NAME}`,
        body: `Hi ${member.firstName || "there"},\n\n${inviter.fullName || "A teammate"} has invited you to join ${
          businessName || "their business"
        } on ${APP_NAME} as ${member.roleLabel}.\n\nSet your password and sign in here:\n\n${inviteUrl}\n\nThis link works once and expires in 7 days.\n\n${APP_NAME}`,
        attachPdf: false,
      });
      emailSent = true;
    } catch (err) {
      emailError = err instanceof Error ? err.message : String(err);
    }
  } else {
    emailError = new EmailNotConfiguredError().message;
  }
  return { inviteUrl, emailSent, emailError };
}

/** GET /api/team-members/roles: the role catalogue, module and capability keys. */
export const roles = defineOp({
  access: "session",
  run: () => ({
    ok: true as const,
    data: Object.values(ROLE_DEFINITIONS),
    modules: ALL_MODULE_KEYS,
    capabilities: ALL_CAPABILITY_KEYS,
  }),
});

/** GET /api/team-members */
export const list = defineOp({
  access: "session",
  run: ({ db }) => ({
    ok: true as const,
    data: listTeamMembers(db),
    roles: Object.values(ROLE_DEFINITIONS),
  }),
});

/** GET /api/team-members/:sourceId (user id, membership id, username or email). */
export const get = defineOp({
  access: "session",
  input: MemberIdInput,
  run: (ctx, { sourceId }) => ({ ok: true as const, data: findMember(ctx, sourceId) }),
});

/** POST /api/team-members: invite a member (status Invited, no password until they accept). 201. */
export const create = defineOp({
  access: "session",
  input: JsonObject,
  run: async (ctx, body) => {
    const auth = requireCapability(
      ctx,
      "canInviteTeamMembers",
      "You do not have permission to invite team members",
    );
    assertValidRole(body.role ?? body.type);
    const role = normalizeRoleName(body.role ?? body.type);
    if (role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can assign the Owner role");
    if (auth.member.role !== "owner" && ROLE_DEFINITIONS[role].level > auth.member.level) {
      throw new OpError(403, "You cannot assign a role higher than your own");
    }
    const created = asBadRequest(() =>
      createTeamMemberRecord(ctx.db, body, {
        status: "Invited",
        allowOwner: auth.member.role === "owner",
        ceiling: ceilingFor(auth),
      }),
    );
    const invite = await sendInvite(ctx, auth.member, created);
    ctx.services.recordEvent("team_members.create", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: created.sourceId,
      role: created.role,
    });
    ctx.setStatus(201);
    return { ok: true as const, data: created, member: created, ...invite };
  },
});

/** POST /api/team-members/:sourceId/invite: send a fresh invite link to a member who has no password yet. */
export const invite = defineOp({
  access: "session",
  input: MemberIdInput,
  run: async (ctx, { sourceId }) => {
    const auth = requireCapability(
      ctx,
      "canInviteTeamMembers",
      "You do not have permission to invite team members",
    );
    const member = findMember(ctx, sourceId);
    // The invite link signs whoever opens it in as this member, so the same rank rules as a password reset apply.
    if (member.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can invite another owner");
    if (auth.member.role !== "owner" && member.level > auth.member.level) {
      throw new OpError(403, "You cannot invite a member with a higher role than yours");
    }
    if (member.hasPassword)
      throw new OpError(
        400,
        "This member has already set a password. Send a password reset instead.",
      );
    return { ok: true as const, ...(await sendInvite(ctx, auth.member, member)) };
  },
});

/** POST /api/team-members/:sourceId/reset-password: email the member a password reset link. 503 without email. */
export const sendPasswordReset = defineOp({
  access: "session",
  input: MemberIdInput,
  run: async (ctx, { sourceId }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to manage team members",
    );
    const member = findMember(ctx, sourceId);
    if (member.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can modify another owner");
    if (auth.member.role !== "owner" && member.level > auth.member.level) {
      throw new OpError(403, "You cannot modify a member with a higher role than yours");
    }
    if (!isEmailConfigured(ctx.db)) throw new EmailNotConfiguredError();
    const base = emailLinkBase(ctx.env, ctx.request, true)!;
    const { token } = createUserToken(ctx.sqlite, member.userSourceId, "reset");
    await sendEmail(ctx.db, {
      entityType: "auth_password_reset",
      entitySourceId: member.userSourceId,
      toEmail: member.email,
      subject: `Reset your ${APP_NAME} password`,
      body: `Hi ${member.firstName || "there"},\n\n${auth.member.fullName} sent you a link to set a new ${APP_NAME} password:\n\n${base}/login?reset=${encodeURIComponent(token)}\n\nThe link works once and expires in 30 minutes.\n\n${APP_NAME}`,
      attachPdf: false,
    });
    return { ok: true as const, emailSent: true };
  },
});

/** PUT /api/team-members/:sourceId: edit a member (role, status, details). Disabling signs them out. */
export const update = defineOp({
  access: "session",
  input: MemberBodyInput,
  run: (ctx, { sourceId, body }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to edit team members",
    );
    assertValidRole(body.role);
    const member = findMember(ctx, sourceId);
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, body);
    if (denied) throw new OpError(403, denied);
    const updated = asBadRequest(() =>
      updateTeamMemberRecord(ctx.db, member.userSourceId, body, { ceiling: ceilingFor(auth) }),
    );
    // A suspended or archived member loses every way in: sessions and personal access tokens.
    // (Tokens are not restored on reactivation; the member creates new ones.)
    if (INACTIVE_STATUSES.has(updated.status)) {
      revokeUserSessions(ctx.sqlite, updated.userSourceId);
      revokeUserApiTokens(ctx.sqlite, updated.userSourceId);
    }
    // Archived (or deleted) means gone from the team: their recurring expenses stop, like FreshBooks.
    // A suspension is temporary, so those keep their schedule.
    if (updated.status === "Archived" || updated.status === "Deleted")
      stopMemberRecurringExpenses(ctx, updated);
    ctx.services.recordEvent("team_members.update", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: updated.sourceId,
      fields: Object.keys(body),
    });
    return { ok: true as const, data: updated, member: updated };
  },
});

/**
 * POST/PUT /api/team-members/:sourceId/permissions: set a member's role and custom permissions.
 * Body: `{ role?, customPermissions? , resetToDefault? }`, or the custom permissions object itself.
 */
export const updatePermissions = defineOp({
  access: "session",
  input: MemberBodyInput,
  run: (ctx, { sourceId, body }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to modify member access",
    );
    assertValidRole(body.role);
    const member = findMember(ctx, sourceId);
    const isObject = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    const change: Record<string, unknown> = {
      ...(body.role ? { role: body.role } : {}),
      customPermissions:
        body.resetToDefault === true
          ? null
          : isObject(body.customPermissions)
            ? body.customPermissions
            : body,
    };
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, change);
    if (denied) throw new OpError(403, denied);
    const updated = asBadRequest(() =>
      updateTeamMemberRecord(ctx.db, member.userSourceId, change, { ceiling: ceilingFor(auth) }),
    );
    ctx.services.recordEvent("team_members.permissions.update", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: updated.sourceId,
    });
    return { ok: true as const, data: updated, permissions: updated.permissions };
  },
});

/**
 * A member removed from the team (deleted or archived): their recurring expenses are deleted, as
 * FreshBooks does. The expenses those already created stay.
 */
function stopMemberRecurringExpenses(ctx: OpContext, member: TeamMemberRecord): void {
  const removed = stopRecurringExpensesOf(ctx, [member.userSourceId]);
  if (removed.length) {
    ctx.services.recordEvent("recurring_expenses.member_removed", "team-api", {
      memberSourceId: member.sourceId,
      recurringExpenses: removed,
    });
  }
}

/** DELETE /api/team-members/:sourceId: removes the member and their credentials and sessions. */
export const remove = defineOp({
  access: "session",
  input: MemberIdInput,
  run: (ctx, { sourceId }) => {
    const auth = requireCapability(
      ctx,
      "canDeleteTeamMembers",
      "You do not have permission to delete team members",
    );
    const member = findMember(ctx, sourceId);
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, {}, "delete");
    if (denied) throw new OpError(403, denied);
    const deleted = asBadRequest(() => deleteTeamMemberRecord(ctx.db, member.userSourceId));
    deleteUserAuthData(ctx.sqlite, deleted.userSourceId);
    stopMemberRecurringExpenses(ctx, deleted);
    ctx.services.recordEvent("team_members.delete", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: deleted.sourceId,
    });
    return { ok: true as const };
  },
});
