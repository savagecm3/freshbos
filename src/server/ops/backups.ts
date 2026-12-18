/**
 * Settings → Backups (owners only): restore points, downloading a backup, restoring one.
 *
 * Everything here hands out or replaces the whole database (password hashes, bank credentials,
 * settings secrets), so every op needs:
 * - the owner, signed in with a browser session (not an API token or a connected app);
 * - a fresh password check, plus the two-factor code when the owner has two-factor on
 *   (`requireFreshAuth`), rate limited. A download or an upload gets a short-lived grant from that
 *   check (`backups.authorize`), used by the requests that page through it.
 *
 * Restore points use Cloudflare's point-in-time recovery (src/server/backups/restore-points.ts).
 * The download is the same database.sql as /api/admin/export and `pnpm run backup`; the upload
 * runs the same staged restore as /api/admin/restore (src/server/ops/admin-restore.ts). Files in
 * R2 aren't in it. Every download and restore is written to the activity log.
 */
import { z } from "zod";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_VERSION } from "../../shared/version";
import { authFor } from "../auth/handler";
import { originOf } from "../auth/mcp-http";
import {
  createRestorePoint,
  getRestorePoint,
  isRestorable,
  listRestorePoints,
  pitrConfigured,
  PitrUnavailableError,
  scheduleRestore,
} from "../backups/restore-points";
import type { RestoreCarry, RestorePoint } from "../backups/restore-points";
import { randomToken } from "../security/passwords";
import { hasCredential, hasTwoFactor, rateLimit, verifyPassword } from "../services/auth-store";
import { ExportTableInput, exportTablePage, listExportTables } from "./admin";
import { forgetRestoredCaches, RestoreInput, runRestore } from "./admin-restore";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const BACKUPS_DOCS_URL = `${REPO_URL}/blob/main/docs/deploy-cloudflare.md#backups`;
const FIFTEEN_MIN = 15 * 60 * 1000;
/** A grant from a password check is good for this long without use. */
const GRANT_IDLE_MS = 10 * 60 * 1000;

/** The signed-in owner, with a browser session. Throws 403 otherwise. */
function requireOwner(ctx: OpContext) {
  const session = ctx.session;
  if (!session || session.member.role !== "owner")
    throw new OpError(403, "Only the account owner can use backups");
  if (session.apiTokenId || session.oauthGrantId)
    throw new OpError(403, "Backups need a signed-in browser session, not an API token");
  return session;
}

export const FreshAuthInput = z.object({
  password: z.string().max(1024).default(""),
  /** The two-factor code (authenticator app) or a backup code, when two-factor is on. */
  code: z.string().trim().max(64).optional(),
});

/** An authenticator app code: six digits. Anything else is tried as a backup code. */
const TOTP_CODE = /^\d{6}$/;

/**
 * Asks Better Auth to check a two-factor code against the signed-in session's user: an
 * authenticator code with `verify-totp`, otherwise a backup code with `verify-backup-code`, which
 * uses it up, as at sign-in.
 */
async function verifyTwoFactorCode(ctx: OpContext, code: string): Promise<boolean> {
  const origin = originOf(ctx.request.url, ctx.request.forwardedProto);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin,
    "user-agent": ctx.request.userAgent ?? "",
    "cf-connecting-ip": ctx.request.clientIp,
  };
  if (ctx.request.cookie) headers.cookie = ctx.request.cookie;
  if (ctx.request.authorization) headers.authorization = ctx.request.authorization;
  const totp = TOTP_CODE.test(code);
  const response = await authFor(ctx.services, origin).handler(
    new Request(`${origin}/api/auth/two-factor/${totp ? "verify-totp" : "verify-backup-code"}`, {
      method: "POST",
      headers,
      // The session already exists: a backup code must not start another one.
      body: JSON.stringify(totp ? { code } : { code, disableSession: true }),
    }),
  );
  return response.ok;
}

/**
 * The owner's password again (and the two-factor code, when it's on). Rate limited per owner and
 * per address. Answers 403, not 401, to a wrong password: 401 would sign the browser out.
 */
export async function requireFreshAuth(
  ctx: OpContext,
  input: z.infer<typeof FreshAuthInput>,
): Promise<{ userSourceId: string }> {
  const session = requireOwner(ctx);
  const { sqlite } = ctx;
  if (
    !rateLimit(`backup-auth:${session.userSourceId}`, 10, FIFTEEN_MIN) ||
    !rateLimit(`backup-auth-ip:${ctx.request.clientIp}`, 20, FIFTEEN_MIN)
  )
    throw new OpError(429, "Too many attempts. Try again in a few minutes.");
  if (
    !input.password ||
    !hasCredential(sqlite, session.userSourceId) ||
    !verifyPassword(sqlite, session.userSourceId, input.password)
  ) {
    ctx.services.recordEvent("backup.password_check_failed", "backups", {
      userSourceId: session.userSourceId,
    });
    throw new OpError(403, "Your password is incorrect", { reauth: "password" });
  }
  if (hasTwoFactor(sqlite, session.userSourceId)) {
    if (!input.code)
      throw new OpError(403, "Enter the code from your authenticator app, or a backup code", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
    if (!(await verifyTwoFactorCode(ctx, input.code)))
      throw new OpError(403, "That two-factor code isn't right", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
  }
  return { userSourceId: session.userSourceId };
}

// ---------------------------------------------------------------------------
// Grants: one password check covers the many requests of one download or upload
// ---------------------------------------------------------------------------

type GrantPurpose = "download" | "restore";
type Grant = {
  userSourceId: string;
  purpose: GrantPurpose;
  expiresAt: number;
  /** A download's grant starts one download only. */
  started: boolean;
};
const grants = new Map<string, Grant>();

function issueGrant(userSourceId: string, purpose: GrantPurpose): string {
  const now = Date.now();
  for (const [k, g] of grants) if (g.expiresAt <= now) grants.delete(k);
  const token = randomToken(24);
  grants.set(token, { userSourceId, purpose, expiresAt: now + GRANT_IDLE_MS, started: false });
  return token;
}

function takeGrant(ctx: OpContext, token: string, purpose: GrantPurpose): Grant {
  const session = requireOwner(ctx);
  const grant = grants.get(token);
  if (
    !grant ||
    grant.purpose !== purpose ||
    grant.userSourceId !== session.userSourceId ||
    grant.expiresAt <= Date.now()
  ) {
    if (grant && grant.expiresAt <= Date.now()) grants.delete(token);
    throw new OpError(403, "Confirm your password again", { reauth: "password" });
  }
  grant.expiresAt = Date.now() + GRANT_IDLE_MS;
  return grant;
}

/** Test hook. */
export function resetBackupGrants() {
  grants.clear();
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

function pointForClient(point: RestorePoint) {
  const { bookmark: _bookmark, ...rest } = point;
  return { ...rest, restorable: isRestorable(point) };
}

/** GET /api/backups: restore points and what's needed to confirm. */
export const status = defineOp({
  access: "session",
  run: (ctx) => {
    const session = requireOwner(ctx);
    const points = listRestorePoints(ctx.sqlite, 100);
    const newest = points[0];
    return {
      ok: true as const,
      pitrAvailable: pitrConfigured(),
      restorePoints: points.map(pointForClient),
      /** The newest point is an undo point: "Undo the last restore" restores it. */
      undoPointId: newest?.kind === "undo" && isRestorable(newest) ? newest.id : null,
      twoFactorRequired: hasTwoFactor(ctx.sqlite, session.userSourceId),
      appVersion: APP_VERSION,
      docsUrl: BACKUPS_DOCS_URL,
    };
  },
});

export const AuthorizeInput = FreshAuthInput.extend({
  purpose: z.enum(["download", "restore"]),
});

/** POST /api/backups/authorize `{ purpose, password, code? }`: a grant for one download or upload. */
export const authorize = defineOp({
  access: "session",
  input: AuthorizeInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    return {
      ok: true as const,
      grant: issueGrant(userSourceId, input.purpose),
      expiresInSeconds: GRANT_IDLE_MS / 1000,
    };
  },
});

export const DownloadStartInput = z.object({ grant: z.string().min(1).max(200) });

/** Starts a download (once per grant): the table listing, and the activity log entry. */
export const downloadStart = defineOp({
  access: "session",
  input: DownloadStartInput,
  run: (ctx, input) => {
    const grant = takeGrant(ctx, input.grant, "download");
    if (grant.started)
      throw new OpError(403, "Confirm your password again", { reauth: "password" });
    grant.started = true;
    const listing = listExportTables(ctx.sqlite);
    ctx.services.recordEvent("backup.downloaded", "backups", {
      userSourceId: grant.userSourceId,
      tables: listing.tables.length,
      rows: listing.tables.reduce((n, t) => n + t.rows, 0),
    });
    return listing;
  },
});

export const DownloadPageInput = ExportTableInput.extend({ grant: z.string().min(1).max(200) });

/** One page of the download. */
export const downloadPage = defineOp({
  access: "session",
  input: DownloadPageInput,
  run: (ctx, { grant: token, ...page }) => {
    const grant = takeGrant(ctx, token, "download");
    if (!grant.started) throw new OpError(409, "The download hasn't started");
    return exportTablePage(ctx.sqlite, page);
  },
});

export const BackupRestoreInput = z.object({
  grant: z.string().min(1).max(200),
  restore: RestoreInput,
});

/**
 * POST /api/backups/restore `{ grant, restore }`: one step of the staged restore (start, rows,
 * commit, abort). Before `commit` replaces the data, a restore point is saved, so the restore can
 * be undone from the restore points list.
 */
export const restore = defineOp({
  access: "session",
  input: BackupRestoreInput,
  run: async (ctx, { grant: token, restore: step }) => {
    const grant = takeGrant(ctx, token, "restore");
    if (step.step !== "commit") return runRestore(ctx.sqlite, step);
    const point = await createRestorePoint(
      ctx.sqlite,
      "before_restore",
      "Before restoring a backup file",
      APP_VERSION,
    );
    const result = runRestore(ctx.sqlite, step);
    forgetRestoredCaches(ctx.services);
    grants.delete(token);
    // After the commit: the backup brought its own activity log.
    ctx.services.recordEvent("backup.restored", "backups", {
      userSourceId: grant.userSourceId,
      tables: result.tables,
      rows: result.rows,
      restorePointId: point?.id ?? null,
    });
    return { ...result, restorePointId: point?.id ?? null };
  },
});

export const RestorePointInput = FreshAuthInput.extend({
  /** The restore point to go back to. */
  id: z.number().int().positive(),
});

/**
 * POST /api/backups/restore-points/restore `{ id, password, code? }`: sets the point for the
 * Durable Object's next start. The route then restarts it and hands the restarted object the
 * carry (src/routes/api/backups/restore-points/restore.ts).
 */
export const restorePoint = defineOp({
  access: "session",
  input: RestorePointInput,
  run: async (ctx, input): Promise<{ ok: true; carry: RestoreCarry; restorePointId: number }> => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const point = getRestorePoint(ctx.sqlite, input.id);
    if (!point) throw new OpError(404, "Restore point not found");
    if (!isRestorable(point))
      throw new OpError(
        410,
        "This restore point is older than 30 days, the longest Cloudflare keeps.",
      );
    try {
      const carry = await scheduleRestore(ctx.sqlite, point, {
        appVersion: APP_VERSION,
        by: userSourceId,
        reason: point.kind === "undo" ? "undo" : "settings",
      });
      return { ok: true as const, carry, restorePointId: point.id };
    } catch (err) {
      if (err instanceof PitrUnavailableError) throw new OpError(501, err.message);
      console.error(`[${APP_NAME}] Restoring a restore point failed`, err);
      throw new OpError(502, "Cloudflare couldn't set up the restore. Nothing was changed.");
    }
  },
});
