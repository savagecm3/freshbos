/**
 * Sign-in, sign-out, password reset / invite acceptance and the signed-in user's own profile:
 * the /api/auth/* endpoints. Plus an admin-token op to set a password when an owner is locked out.
 */
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { authFor, authSecret } from "../auth/handler";
import { originOf } from "../auth/mcp-http";
import { readSessionToken } from "../auth/session-cookie";
import { validatePasswordPolicy } from "../security/passwords";
import {
  activateInvitedMember,
  findLoginMember,
  getTeamMemberByUserId,
  parseSessionTokenFromHeaders,
  touchLastLogin,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import {
  consumeUserToken,
  createApiToken,
  createUserToken,
  ensureAuthUser,
  hasCredential,
  hasTwoFactor,
  listApiTokens,
  peekUserToken,
  rateLimit,
  resetRateLimit,
  revokeApiToken,
  revokeSession,
  revokeUserSessions,
  setPassword,
  verifyPassword,
} from "../services/auth-store";
import {
  EMAIL_NOT_CONFIGURED_MESSAGE,
  isEmailConfigured,
  sendEmail,
} from "../services/email-service";
import { getBusinessProfile, isValidTimezone } from "../settings-store";
import { buildSessionPayload, emailLinkBase, INACTIVE_STATUSES, toSessionUser } from "./session";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const GENERIC_LOGIN_ERROR = "Invalid email/username or password";
const INVALID_LINK = "This link is invalid or has expired.";
const FIFTEEN_MIN = 15 * 60 * 1000;

/** Text field that may be absent; other JSON types are tolerated and treated as absent. */
const looseText = z
  .unknown()
  .optional()
  .transform((v) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined));

const firstIdentifier = (...values: Array<string | undefined>) =>
  (values.find((v) => v !== undefined) ?? "").trim().toLowerCase().slice(0, 254);

/** Starts a session, then re-reads the member so the payload has the new status and lastLoginAt. */
function signedInPayload(ctx: OpContext, member: TeamMemberRecord) {
  ctx.startSession(member);
  const fresh = getTeamMemberByUserId(ctx.db, member.userSourceId)!;
  return {
    ...buildSessionPayload(ctx.services, fresh),
    ok: true as const,
    user: toSessionUser(ctx.services, fresh),
  };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** GET /api/auth/session */
export const session = defineOp({
  access: "public",
  run: (ctx) => buildSessionPayload(ctx.services, ctx.session?.member ?? null),
});

export const LoginInput = z.object({
  identifier: looseText,
  email: looseText,
  username: looseText,
  password: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/auth/login { identifier, password }: signs in through Better Auth's email/password
 * sign-in (src/server/auth/better-auth.ts), which checks the password and, for members with
 * two-factor authentication, answers `twoFactorRequired` instead of starting a session. The second
 * step is Better Auth's /api/auth/two-factor/verify-totp (or verify-backup-code).
 */
export const login = defineOp({
  access: "public",
  input: LoginInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.identifier, input.email, input.username);
    const password = input.password;
    if (!identifier || !password)
      throw new OpError(400, "Email/username and password are required");

    if (
      !rateLimit(`login-ip:${ctx.request.clientIp}`, 30, FIFTEEN_MIN) ||
      !rateLimit(`login-id:${identifier}`, 10, FIFTEEN_MIN)
    ) {
      throw new OpError(429, "Too many sign-in attempts. Try again in a few minutes.");
    }

    const member = findLoginMember(db, identifier);
    const email = member ? ensureAuthUser(sqlite, member.userSourceId) : null;
    if (!member || !email || !hasCredential(sqlite, member.userSourceId)) {
      // Always run the slow hash, so a missing account takes as long as a wrong password.
      verifyPassword(sqlite, "__none__", password);
      throw new OpError(401, GENERIC_LOGIN_ERROR);
    }
    if (INACTIVE_STATUSES.has(member.status)) {
      if (!verifyPassword(sqlite, member.userSourceId, password))
        throw new OpError(401, GENERIC_LOGIN_ERROR);
      throw new OpError(403, "This account is disabled. Ask an owner to reactivate it.");
    }

    const result = await betterAuthSignIn(ctx, email, password);
    if (!result.ok) throw new OpError(401, GENERIC_LOGIN_ERROR);
    resetRateLimit(`login-id:${identifier}`);
    if (member.status === "Invited") activateInvitedMember(db, member.userSourceId);
    if (result.twoFactorRequired) {
      return {
        ok: true as const,
        authenticated: false,
        twoFactorRequired: true,
      };
    }
    touchLastLogin(db, member.userSourceId);
    ctx.services.recordEvent("auth.login", "auth-api", { userSourceId: member.userSourceId });
    const fresh = getTeamMemberByUserId(db, member.userSourceId)!;
    return {
      ...buildSessionPayload(ctx.services, fresh),
      ok: true as const,
      user: toSessionUser(ctx.services, fresh),
    };
  },
});

/** Runs Better Auth's email/password sign-in in-process and passes its cookies on. */
async function betterAuthSignIn(
  ctx: OpContext,
  email: string,
  password: string,
): Promise<{ ok: boolean; twoFactorRequired?: boolean }> {
  const origin = originOf(ctx.request.url, ctx.request.forwardedProto);
  const response = await authFor(ctx.services, origin).handler(
    new Request(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "user-agent": ctx.request.userAgent ?? "",
        "cf-connecting-ip": ctx.request.clientIp,
      },
      body: JSON.stringify({ email, password, rememberMe: true }),
    }),
  );
  if (!response.ok) return { ok: false };
  for (const cookie of response.headers.getSetCookie()) ctx.appendHeader("Set-Cookie", cookie);
  const body = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean };
  return { ok: true, twoFactorRequired: Boolean(body.twoFactorRedirect) };
}

/** POST /api/auth/logout: revokes the session server-side and clears the cookie. */
export const logout = defineOp({
  access: "public",
  run: (ctx) => {
    // Revoke whatever token was sent, even when its member has since been disabled.
    const raw = parseSessionTokenFromHeaders({
      authorization: ctx.request.authorization ?? undefined,
      cookie: ctx.request.cookie ?? undefined,
    });
    const token = raw ? readSessionToken(raw, authSecret(ctx.services)) : null;
    if (token) revokeSession(ctx.sqlite, token);
    ctx.clearSessionCookie();
    return { ok: true as const, authenticated: false };
  },
});

// ---------------------------------------------------------------------------
// Password reset (forgot password) and invite acceptance
// ---------------------------------------------------------------------------

export const ForgotPasswordInput = z.object({
  email: looseText,
  identifier: looseText,
  username: looseText,
});

/** POST /api/auth/forgot-password (and its alias /api/auth/magic-link). Never reveals whether an account exists. */
export const forgotPassword = defineOp({
  access: "public",
  input: ForgotPasswordInput,
  run: (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.email, input.identifier, input.username);
    const generic = {
      ok: true as const,
      message: "If an account exists for that address, a reset link has been emailed.",
    };
    if (!identifier) throw new OpError(400, "Email is required");

    if (
      !rateLimit(`forgot-ip:${ctx.request.clientIp}`, 5, FIFTEEN_MIN) ||
      !rateLimit(`forgot-id:${identifier}`, 3, 60 * 60 * 1000)
    ) {
      return generic;
    }

    // Install-wide configuration problems are reported the same way for every address, so they
    // reveal nothing about which accounts exist.
    if (!isEmailConfigured(db)) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Password reset requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(
        503,
        "Password reset links are not available: APP_URL is not set on the server.",
      );
    }

    const member = findLoginMember(db, identifier);
    if (!member || INACTIVE_STATUSES.has(member.status) || !member.email) return generic;

    const { token } = createUserToken(sqlite, member.userSourceId, "reset");
    const url = `${base}/login?reset=${encodeURIComponent(token)}`;
    const businessName = getBusinessProfile(db).name;
    // Sent after the response, so a request for a real account answers as fast as one for an
    // unknown address (no timing difference to probe for accounts).
    const body = `Hi ${member.firstName || "there"},\n\nSomeone asked to reset the password for your ${APP_NAME} account${
      businessName ? ` at ${businessName}` : ""
    }. Use this link to choose a new password:\n\n${url}\n\nThe link works once and expires in 30 minutes. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`;
    const toEmail = member.email;
    runAfterResponse(ctx.services, "Password reset email", () =>
      sendEmail(db, {
        entityType: "auth_password_reset",
        entitySourceId: member.userSourceId,
        toEmail,
        subject: `Reset your ${APP_NAME} password`,
        body,
        attachPdf: false,
      }),
    );
    ctx.services.recordEvent("auth.password_reset_requested", "auth-api", {
      userSourceId: member.userSourceId,
    });
    return generic;
  },
});

export const CheckResetTokenInput = z.object({ token: z.string().max(512).default("") });

/** GET /api/auth/reset-password?token=: is this reset/invite link still valid, and for whom? */
export const checkResetToken = defineOp({
  access: "public",
  input: CheckResetTokenInput,
  run: (ctx, { token }) => {
    const found = peekUserToken(ctx.sqlite, token);
    if (!found) throw new OpError(400, INVALID_LINK, { valid: false });
    const member = getTeamMemberByUserId(ctx.db, found.userSourceId);
    return {
      ok: true as const,
      valid: true,
      purpose: found.purpose,
      email: member?.email ?? "",
      firstName: member?.firstName ?? "",
    };
  },
});

export const ResetPasswordInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
  password: z.unknown().optional(),
  newPassword: z.unknown().optional(),
});

/** POST /api/auth/reset-password (and its alias /api/auth/verify-token): set a password from a reset or invite link. */
export const resetPassword = defineOp({
  access: "public",
  input: ResetPasswordInput,
  run: (ctx, input) => {
    const { db, sqlite } = ctx;
    if (!rateLimit(`reset-ip:${ctx.request.clientIp}`, 20, FIFTEEN_MIN))
      throw new OpError(429, "Too many attempts. Try again later.");
    const policy = validatePasswordPolicy(input.password ?? input.newPassword);
    if (!input.token) throw new OpError(400, "Token is required");
    if (!policy.ok) throw new OpError(400, policy.error);
    if (!peekUserToken(sqlite, input.token)) throw new OpError(400, INVALID_LINK);

    const consumed = consumeUserToken(sqlite, input.token);
    if (!consumed) throw new OpError(400, INVALID_LINK);
    const member = getTeamMemberByUserId(db, consumed.userSourceId);
    if (!member || INACTIVE_STATUSES.has(member.status))
      throw new OpError(403, "This account is disabled.");
    setPassword(sqlite, member.userSourceId, policy.password);
    revokeUserSessions(sqlite, member.userSourceId);
    if (consumed.purpose === "invite") activateInvitedMember(db, member.userSourceId);
    // With two-factor authentication on, a reset link alone doesn't sign in: the member signs in
    // with the new password and their second factor.
    const payload = hasTwoFactor(sqlite, member.userSourceId)
      ? { ...buildSessionPayload(ctx.services, null), ok: true as const }
      : signedInPayload(ctx, member);
    ctx.services.recordEvent(
      consumed.purpose === "invite" ? "auth.invite_accepted" : "auth.password_reset",
      "auth-api",
      {
        userSourceId: member.userSourceId,
      },
    );
    return payload;
  },
});

// ---------------------------------------------------------------------------
// Signed-in user: change password, edit own profile
// ---------------------------------------------------------------------------

export const ChangePasswordInput = z.object({
  currentPassword: z.unknown().optional(),
  newPassword: z.unknown().optional(),
  password: z.unknown().optional(),
});

/** POST /api/auth/change-password { currentPassword, newPassword }. Signs out the user's other sessions. */
export const changePassword = defineOp({
  access: "session",
  input: ChangePasswordInput,
  run: (ctx, input) => {
    const auth = ctx.session!;
    const { sqlite } = ctx;
    if (!rateLimit(`change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN))
      throw new OpError(429, "Too many attempts. Try again later.");
    const current = typeof input.currentPassword === "string" ? input.currentPassword : "";
    if (
      hasCredential(sqlite, auth.userSourceId) &&
      !verifyPassword(sqlite, auth.userSourceId, current)
    ) {
      throw new OpError(400, "Current password is incorrect");
    }
    const policy = validatePasswordPolicy(input.newPassword ?? input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    setPassword(sqlite, auth.userSourceId, policy.password);
    revokeUserSessions(sqlite, auth.userSourceId, auth.token);
    ctx.services.recordEvent("auth.change_password", "auth-api", {
      userSourceId: auth.userSourceId,
    });
    return { ok: true as const };
  },
});

const optText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Fields a signed-in user may change on their own profile. Unknown keys are dropped. */
export const ProfileUpdateInput = z.object({
  firstName: optText(100),
  lastName: optText(100),
  phone: optText(40),
  timezone: optText(64),
  language: optText(35),
  username: optText(60),
  jobTitle: optText(100),
  email: optText(254),
  currentPassword: z.string().max(1024).nullable().optional(),
  newPassword: z.string().max(1024).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
});

const PROFILE_FIELDS = [
  "firstName",
  "lastName",
  "phone",
  "timezone",
  "language",
  "username",
  "jobTitle",
] as const;

/** POST/PUT /api/auth/profile. Changing the email or password needs the current password. */
export const updateProfile = defineOp({
  access: "session",
  input: ProfileUpdateInput,
  run: (ctx, body) => {
    const auth = ctx.session!;
    const { db, sqlite } = ctx;
    const me = auth.member;
    const updates: Record<string, unknown> = {};
    for (const key of PROFILE_FIELDS) if (body[key] !== undefined) updates[key] = body[key];
    if (
      typeof updates.timezone === "string" &&
      updates.timezone &&
      !isValidTimezone(updates.timezone)
    ) {
      throw new OpError(400, "Unknown timezone");
    }

    const wantsEmailChange =
      Boolean(body.email?.trim()) && body.email!.trim().toLowerCase() !== me.email.toLowerCase();
    const newPassword = body.newPassword ?? body.password;
    const wantsPasswordChange = typeof newPassword === "string" && newPassword.length > 0;

    if (wantsEmailChange || wantsPasswordChange) {
      if (!rateLimit(`change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN))
        throw new OpError(429, "Too many attempts. Try again later.");
      if (!verifyPassword(sqlite, auth.userSourceId, body.currentPassword ?? "")) {
        throw new OpError(400, "Enter your current password to change your email or password");
      }
    }
    if (wantsEmailChange) updates.email = body.email!.trim().toLowerCase();
    // Check the new password before saving anything, so a rejected password doesn't half-apply the update.
    const policy = wantsPasswordChange ? validatePasswordPolicy(newPassword) : null;
    if (policy && !policy.ok) throw new OpError(400, policy.error);

    let updated: TeamMemberRecord;
    try {
      updated = updateTeamMemberRecord(db, auth.userSourceId, updates);
    } catch (err) {
      throw new OpError(400, err instanceof Error ? err.message : String(err));
    }
    if (policy?.ok) {
      setPassword(sqlite, auth.userSourceId, policy.password);
      revokeUserSessions(sqlite, auth.userSourceId, auth.token);
    }
    ctx.services.recordEvent("auth.profile.update", "auth-api", {
      userSourceId: auth.userSourceId,
      fields: Object.keys(updates),
    });
    const user = toSessionUser(ctx.services, updated);
    return { ok: true as const, user, data: user };
  },
});

// ---------------------------------------------------------------------------
// Admin: set a password with the ADMIN_SEED_TOKEN (locked-out owner, no email configured)
// ---------------------------------------------------------------------------

export const AdminSetPasswordInput = z.object({
  identifier: z.string().trim().toLowerCase().min(1).max(254),
  password: z.string().max(1024),
});

/**
 * POST /api/admin/set-password { identifier, password } with `Authorization: Bearer <ADMIN_SEED_TOKEN>`.
 * Sets the password, activates an invited member and signs the user out everywhere.
 * `pnpm run auth:set-password` (src/scripts/set-password.ts) calls this endpoint.
 */
export const adminSetPassword = defineOp({
  access: "admin",
  input: AdminSetPasswordInput,
  run: (ctx, input) => {
    const member = findLoginMember(ctx.db, input.identifier);
    if (!member) throw new OpError(404, `No user found for "${input.identifier}".`);
    const policy = validatePasswordPolicy(input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    setPassword(ctx.sqlite, member.userSourceId, policy.password);
    revokeUserSessions(ctx.sqlite, member.userSourceId);
    if (member.status === "Invited") activateInvitedMember(ctx.db, member.userSourceId);
    ctx.services.recordEvent("auth.admin_set_password", "admin-api", {
      userSourceId: member.userSourceId,
    });
    return {
      ok: true as const,
      email: member.email,
      status: getTeamMemberByUserId(ctx.db, member.userSourceId)?.status ?? member.status,
    };
  },
});

// ---------------------------------------------------------------------------
// Personal access tokens (API / MCP bearer tokens)
// ---------------------------------------------------------------------------

/** GET /api/auth/tokens: lists the signed-in user's active personal access tokens (never raw secrets). */
export const listTokens = defineOp({
  access: "session",
  run: (ctx) => {
    const auth = ctx.session!;
    return { data: listApiTokens(ctx.sqlite, auth.userSourceId) };
  },
});

export const CreateApiTokenInput = z.object({
  name: z.string().trim().min(1, "Token name is required").max(100),
  readOnly: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

/** POST /api/auth/tokens: mints a new personal access token for the signed-in user (secret shown once). */
export const createToken = defineOp({
  access: "session",
  input: CreateApiTokenInput,
  run: (ctx, input) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be created from a signed-in session");
    const created = createApiToken(ctx.sqlite, auth.userSourceId, {
      name: input.name,
      readOnly: input.readOnly ?? false,
      expiresInDays: input.expiresInDays ?? null,
    });
    ctx.setStatus(201);
    ctx.services.recordEvent("auth.token.create", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: created.record.id,
      readOnly: created.record.readOnly,
    });
    return { ok: true as const, token: created.token, data: created.record };
  },
});

export const RevokeApiTokenInput = z.object({
  id: z.string().trim().min(1).max(100),
});

/** DELETE /api/auth/tokens/:tokenId: revokes one of the signed-in user's personal access tokens. */
export const revokeToken = defineOp({
  access: "session",
  input: RevokeApiTokenInput,
  run: (ctx, { id }) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be revoked from a signed-in session");
    const revoked = revokeApiToken(ctx.sqlite, auth.userSourceId, id);
    if (!revoked) throw new OpError(404, "Token not found");
    ctx.services.recordEvent("auth.token.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: id,
    });
    return { ok: true as const };
  },
});
