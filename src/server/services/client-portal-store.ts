/**
 * Client portal persistence: one-time sign-in links and sessions for CLIENTS (not team members).
 *
 * Kept entirely apart from staff auth (auth-store.ts): separate tables, a separate cookie name and
 * cookie path, and a session that names a client, never a user. A client token can never be found
 * by the staff session lookup and a staff token can never be found here.
 *
 * Raw tokens are never stored: only their SHA-256.
 */
import { randomToken, sha256Hex } from "../security/passwords";
import type { SqlLike } from "./auth-store";

/** Cookie for client portal sessions. Never the staff `freshbos_session` cookie. */
export const CLIENT_PORTAL_COOKIE_NAME = "freshbos_client_portal";
/** The cookie is only sent to the portal API, so it never reaches the staff API. */
export const CLIENT_PORTAL_COOKIE_PATH = "/api/portal";
export const CLIENT_PORTAL_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CLIENT_PORTAL_LINK_TTL_MS = 15 * 60 * 1000;
/** A link the business sends from the client page ("Send portal invite") waits longer to be opened. */
export const CLIENT_PORTAL_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const CLIENT_PORTAL_TABLES = ["client_portal_tokens", "client_portal_sessions"] as const;

const DDL = [
  `CREATE TABLE IF NOT EXISTS client_portal_tokens (
    token_hash TEXT PRIMARY KEY,
    client_source_id TEXT NOT NULL,
    email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS client_portal_tokens_client_idx ON client_portal_tokens(client_source_id, email)`,
  `CREATE TABLE IF NOT EXISTS client_portal_sessions (
    id_hash TEXT PRIMARY KEY,
    client_source_id TEXT NOT NULL,
    email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    user_agent TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS client_portal_sessions_client_idx ON client_portal_sessions(client_source_id)`,
];

export function ensureClientPortalTables(sqlite: SqlLike): void {
  for (const ddl of DDL) sqlite.exec(ddl);
}

export function purgeExpiredClientPortalRows(sqlite: SqlLike): void {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  sqlite
    .prepare(
      "DELETE FROM client_portal_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
    )
    .run(cutoff, cutoff);
  sqlite
    .prepare("DELETE FROM client_portal_tokens WHERE expires_at < ? OR used_at IS NOT NULL")
    .run(cutoff);
}

const nowIso = () => new Date().toISOString();
const plausible = (token: string | null | undefined): token is string =>
  typeof token === "string" && token.length >= 20 && token.length <= 200;

// ---------------------------------------------------------------------------
// One-time sign-in links
// ---------------------------------------------------------------------------

/** Creates a single-use sign-in link token. Any older unused link for the same client and email stops working. */
export function createClientPortalLinkToken(
  sqlite: SqlLike,
  clientSourceId: string,
  email: string,
  ttlMs: number = CLIENT_PORTAL_LINK_TTL_MS,
): { token: string; expiresAt: Date } {
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + ttlMs);
  sqlite
    .prepare("DELETE FROM client_portal_tokens WHERE client_source_id = ? AND email = ?")
    .run(clientSourceId, email);
  sqlite
    .prepare(
      "INSERT INTO client_portal_tokens (token_hash, client_source_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(sha256Hex(token), clientSourceId, email, nowIso(), expiresAt.toISOString());
  return { token, expiresAt };
}

/**
 * Validates and burns a sign-in link token. Returns who it was for, or null when it is unknown, used
 * or expired. Runs synchronously inside the Durable Object, so two requests can't both consume it.
 */
export function consumeClientPortalLinkToken(
  sqlite: SqlLike,
  token: string,
): { clientSourceId: string; email: string } | null {
  if (!plausible(token)) return null;
  const tokenHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      "SELECT client_source_id, email, expires_at, used_at FROM client_portal_tokens WHERE token_hash = ?",
    )
    .get(tokenHash) as
    | { client_source_id: string; email: string; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.used_at) return null;
  const expires = Date.parse(row.expires_at);
  // Burn it either way, so an expired link can't be retried.
  sqlite
    .prepare("UPDATE client_portal_tokens SET used_at = ? WHERE token_hash = ?")
    .run(nowIso(), tokenHash);
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  return { clientSourceId: row.client_source_id, email: row.email };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export type ClientPortalSession = {
  idHash: string;
  clientSourceId: string;
  email: string;
  expiresAt: string;
};

export function createClientPortalSession(
  sqlite: SqlLike,
  clientSourceId: string,
  email: string,
  userAgent?: string | null,
): { token: string; expiresAt: Date } {
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CLIENT_PORTAL_SESSION_TTL_MS);
  sqlite
    .prepare(
      "INSERT INTO client_portal_sessions (id_hash, client_source_id, email, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      sha256Hex(token),
      clientSourceId,
      email,
      now.toISOString(),
      expiresAt.toISOString(),
      now.toISOString(),
      (userAgent ?? "").slice(0, 300),
    );
  return { token, expiresAt };
}

/** Looks a client session up by raw token. Null for unknown, expired or revoked sessions. */
export function getClientPortalSession(
  sqlite: SqlLike,
  token: string | null | undefined,
): ClientPortalSession | null {
  if (!plausible(token)) return null;
  const row = sqlite
    .prepare(
      "SELECT id_hash, client_source_id, email, expires_at, revoked_at FROM client_portal_sessions WHERE id_hash = ?",
    )
    .get(sha256Hex(token)) as
    | {
        id_hash: string;
        client_source_id: string;
        email: string;
        expires_at: string;
        revoked_at: string | null;
      }
    | undefined;
  if (!row || row.revoked_at) return null;
  const expires = Date.parse(row.expires_at);
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  return {
    idHash: row.id_hash,
    clientSourceId: row.client_source_id,
    email: row.email,
    expiresAt: row.expires_at,
  };
}

export function revokeClientPortalSession(sqlite: SqlLike, token: string | null | undefined): void {
  if (!plausible(token)) return;
  sqlite
    .prepare(
      "UPDATE client_portal_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL",
    )
    .run(nowIso(), sha256Hex(token));
}

/** Reads the client portal cookie (exact name; the staff cookie is never accepted). */
export function parseClientPortalCookie(cookie: string | null | undefined): string | null {
  if (!cookie) return null;
  const match = cookie.match(/(?:^|;\s*)freshbos_client_portal=([^;]+)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return null;
  }
}

/**
 * Ends every session and unused sign-in link of `email` for one client (a team member was removed).
 * Their next request fails anyway, because the address no longer belongs to the client; this makes
 * it immediate and clears the links.
 */
export function revokeClientPortalAccess(
  sqlite: SqlLike,
  clientSourceId: string,
  email: string,
): void {
  sqlite
    .prepare(
      "UPDATE client_portal_sessions SET revoked_at = ? WHERE client_source_id = ? AND email = ? AND revoked_at IS NULL",
    )
    .run(nowIso(), clientSourceId, email);
  sqlite
    .prepare("DELETE FROM client_portal_tokens WHERE client_source_id = ? AND email = ?")
    .run(clientSourceId, email);
}

/** Moves sessions and sign-in links from one client to another (merging two clients). */
export function moveClientPortalRows(sqlite: SqlLike, fromClient: string, toClient: string): void {
  sqlite
    .prepare("UPDATE client_portal_sessions SET client_source_id = ? WHERE client_source_id = ?")
    .run(toClient, fromClient);
  sqlite
    .prepare("UPDATE client_portal_tokens SET client_source_id = ? WHERE client_source_id = ?")
    .run(toClient, fromClient);
}
