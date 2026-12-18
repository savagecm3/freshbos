/**
 * Connected apps: MCP clients (Claude and others) a member approved through OAuth sign-in
 * (Better Auth's MCP plugin, src/server/auth/better-auth.ts). Settings → API & MCP Server lists
 * them; disconnecting deletes the consent and revokes the app's tokens, which stops its access
 * tokens at once (src/server/auth/mcp-token.ts checks the consent on every request).
 *
 *   GET    /api/auth/connected-apps        the signed-in member's apps
 *   DELETE /api/auth/connected-apps/:id    disconnect one
 */
import { z } from "zod";
import { MCP_WRITE_SCOPE } from "../auth/better-auth";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export type ConnectedApp = {
  id: string;
  clientId: string;
  clientName: string;
  /** Host the app receives sign-ins at, e.g. claude.ai or localhost. */
  redirectHost: string;
  readOnly: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
  /** When the connection lapses unless the app refreshes it. */
  expiresAt: string | null;
};

function jsonList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return value.split(/\s+/).filter(Boolean);
  }
}

function hostOf(uri: string | undefined): string {
  if (!uri) return "";
  try {
    const url = new URL(uri);
    return url.host || `${url.protocol}//`;
  } catch {
    return uri;
  }
}

const iso = (ms: number | null) => (ms ? new Date(Number(ms)).toISOString() : null);

function requireBrowserSession(ctx: OpContext) {
  const auth = ctx.session!;
  if (auth.apiTokenId || auth.oauthGrantId)
    throw new OpError(403, "Connected apps can only be managed from a signed-in session");
  return auth;
}

export function listConnectedApps(ctx: OpContext, userSourceId: string): ConnectedApp[] {
  const rows = ctx.sqlite
    .prepare(
      `SELECT c.id, c.client_id, c.scopes, c.created_at, o.name, o.redirect_uris,
         (SELECT MAX(r.created_at) FROM oauth_refresh_token r
            WHERE r.user_id = c.user_id AND r.client_id = c.client_id) AS last_used_at,
         (SELECT MAX(r.expires_at) FROM oauth_refresh_token r
            WHERE r.user_id = c.user_id AND r.client_id = c.client_id AND r.revoked IS NULL) AS expires_at
       FROM oauth_consent c JOIN oauth_client o ON o.client_id = c.client_id
       WHERE c.user_id = ?
       ORDER BY c.created_at DESC`,
    )
    .all(userSourceId) as Array<{
    id: string;
    client_id: string;
    scopes: string;
    created_at: number | null;
    name: string | null;
    redirect_uris: string | null;
    last_used_at: number | null;
    expires_at: number | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    clientId: row.client_id,
    clientName: row.name || hostOf(row.client_id) || "Unnamed app",
    redirectHost: hostOf(jsonList(row.redirect_uris)[0]),
    readOnly: !jsonList(row.scopes).includes(MCP_WRITE_SCOPE),
    createdAt: iso(row.created_at),
    lastUsedAt: iso(row.last_used_at),
    expiresAt: iso(row.expires_at),
  }));
}

/** GET /api/auth/connected-apps */
export const list = defineOp({
  access: "session",
  run: (ctx) => {
    const auth = requireBrowserSession(ctx);
    return { data: listConnectedApps(ctx, auth.userSourceId) };
  },
});

/** DELETE /api/auth/connected-apps/:id */
export const revoke = defineOp({
  access: "session",
  input: z.object({ id: z.string().min(1).max(100) }),
  run: (ctx, { id }) => {
    const auth = requireBrowserSession(ctx);
    const consent = ctx.sqlite
      .prepare("SELECT client_id FROM oauth_consent WHERE id = ? AND user_id = ?")
      .get(id, auth.userSourceId) as { client_id?: string } | undefined;
    if (!consent?.client_id) throw new OpError(404, "Connected app not found");
    const now = Date.now();
    ctx.sqlite
      .prepare("DELETE FROM oauth_consent WHERE user_id = ? AND client_id = ?")
      .run(auth.userSourceId, consent.client_id);
    for (const table of ["oauth_access_token", "oauth_refresh_token"])
      ctx.sqlite
        .prepare(
          `UPDATE ${table} SET revoked = ? WHERE user_id = ? AND client_id = ? AND revoked IS NULL`,
        )
        .run(now, auth.userSourceId, consent.client_id);
    ctx.services.recordEvent("auth.oauth.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      clientId: consent.client_id,
    });
    return { ok: true as const };
  },
});
