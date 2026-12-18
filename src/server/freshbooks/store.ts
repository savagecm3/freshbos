/**
 * Persistence for the in-app FreshBooks import: the connection to the user's own FreshBooks app
 * (one per install) and single-use OAuth states.
 *
 * The client secret and the OAuth tokens are sealed with SETTINGS_ENCRYPTION_KEY (secret-box)
 * before they are written, and only `loadCredentials` ever opens them. Nothing in this module
 * returns them to an op's response: `publicConnection` is the only view the API exposes.
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { randomToken, sha256Hex } from "../security/passwords";
import { isEncryptionEnabled, openSecret, sealSecret } from "../security/secret-box";
import type { FreshBooksBusiness, FreshBooksTokens } from "./client";

/** How long a `state` from "Connect FreshBooks" stays valid. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

const CONNECTION_ID = 1;

type ConnectionRow = {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  access_token: string | null;
  refresh_token: string | null;
  token_expires_at: number | null;
  scope: string | null;
  identity_id: string | null;
  businesses_json: string;
  selected_business_id: string | null;
  connected_by: string | null;
  connected_at: string | null;
  updated_at: string;
};

/** What the browser may see about the connection. No secrets, no tokens. */
export type PublicConnection = {
  clientId: string;
  clientSecretSet: boolean;
  redirectUri: string;
  connected: boolean;
  connectedAt: string | null;
  tokenExpiresAt: string | null;
  businesses: FreshBooksBusiness[];
  selectedBusinessId: string | null;
};

/** Decrypted credentials, for the token exchange and the import job only. */
export type FreshBooksCredentials = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokens: FreshBooksTokens | null;
  businesses: FreshBooksBusiness[];
  selectedBusinessId: string | null;
};

export class CredentialsUnavailableError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "CredentialsUnavailableError";
  }
}

/** Secrets may only be stored unencrypted outside production. */
export function encryptionStatus(production: boolean): {
  enabled: boolean;
  required: boolean;
  canStore: boolean;
} {
  const enabled = isEncryptionEnabled();
  return { enabled, required: production, canStore: enabled || !production };
}

function nowIso() {
  return new Date().toISOString();
}

function readRow(sqlite: SqliteDatabase): ConnectionRow | null {
  return (
    (sqlite.prepare("SELECT * FROM freshbooks_connections WHERE id = ?").get(CONNECTION_ID) as
      | ConnectionRow
      | undefined) ?? null
  );
}

function parseBusinesses(json: string | null): FreshBooksBusiness[] {
  try {
    const parsed = JSON.parse(json ?? "[]") as unknown;
    return Array.isArray(parsed) ? (parsed as FreshBooksBusiness[]) : [];
  } catch {
    return [];
  }
}

export function publicConnection(sqlite: SqliteDatabase): PublicConnection | null {
  const row = readRow(sqlite);
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientSecretSet: Boolean(row.client_secret),
    redirectUri: row.redirect_uri,
    connected: Boolean(row.access_token),
    connectedAt: row.connected_at,
    tokenExpiresAt: row.token_expires_at ? new Date(row.token_expires_at).toISOString() : null,
    businesses: parseBusinesses(row.businesses_json),
    selectedBusinessId: row.selected_business_id,
  };
}

/**
 * Saves the FreshBooks app (client id/secret, redirect URI) before the OAuth redirect. A different
 * client id or redirect URI drops the tokens of the previous app. `clientSecret` may be omitted to
 * keep the stored one (reconnecting the same app).
 */
export function saveApp(
  sqlite: SqliteDatabase,
  app: { clientId: string; clientSecret?: string | null; redirectUri: string },
): void {
  const existing = readRow(sqlite);
  const now = nowIso();
  const secret = app.clientSecret
    ? sealSecret(app.clientSecret)
    : existing && existing.client_id === app.clientId
      ? existing.client_secret
      : null;
  if (!secret)
    throw new CredentialsUnavailableError("Enter the Client Secret of your FreshBooks app.");
  const sameApp =
    existing && existing.client_id === app.clientId && existing.redirect_uri === app.redirectUri;
  if (!existing) {
    sqlite
      .prepare(
        `INSERT INTO freshbooks_connections (id, client_id, client_secret, redirect_uri, businesses_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', ?, ?)`,
      )
      .run(CONNECTION_ID, app.clientId, secret, app.redirectUri, now, now);
    return;
  }
  sqlite
    .prepare(
      `UPDATE freshbooks_connections SET client_id = ?, client_secret = ?, redirect_uri = ?, updated_at = ?
       ${sameApp ? "" : ", access_token = NULL, refresh_token = NULL, token_expires_at = NULL, scope = NULL"}
       WHERE id = ?`,
    )
    .run(app.clientId, secret, app.redirectUri, now, CONNECTION_ID);
}

/** Stores new tokens (sealed). */
export function saveTokens(sqlite: SqliteDatabase, tokens: FreshBooksTokens): void {
  sqlite
    .prepare(
      `UPDATE freshbooks_connections SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
         token_expires_at = ?, scope = COALESCE(?, scope), updated_at = ?
       WHERE id = ?`,
    )
    .run(
      sealSecret(tokens.accessToken),
      tokens.refreshToken ? sealSecret(tokens.refreshToken) : null,
      tokens.expiresAt,
      tokens.scope,
      nowIso(),
      CONNECTION_ID,
    );
}

/** After the OAuth callback: tokens plus the discovered businesses. One business is selected automatically. */
export function completeConnection(
  sqlite: SqliteDatabase,
  details: {
    tokens: FreshBooksTokens;
    identityId: string | null;
    businesses: FreshBooksBusiness[];
    connectedBy: string;
  },
): void {
  saveTokens(sqlite, details.tokens);
  const row = readRow(sqlite);
  const keep =
    row?.selected_business_id &&
    details.businesses.some((b) => b.businessId === row.selected_business_id);
  const selected = keep
    ? row!.selected_business_id
    : details.businesses.length === 1
      ? details.businesses[0]!.businessId
      : null;
  sqlite
    .prepare(
      `UPDATE freshbooks_connections SET identity_id = ?, businesses_json = ?, selected_business_id = ?,
         connected_by = ?, connected_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      details.identityId,
      JSON.stringify(details.businesses),
      selected,
      details.connectedBy,
      nowIso(),
      nowIso(),
      CONNECTION_ID,
    );
}

export function selectBusiness(
  sqlite: SqliteDatabase,
  businessId: string,
): FreshBooksBusiness | null {
  const row = readRow(sqlite);
  const business = row
    ? parseBusinesses(row.businesses_json).find((b) => b.businessId === businessId)
    : undefined;
  if (!business) return null;
  sqlite
    .prepare(
      "UPDATE freshbooks_connections SET selected_business_id = ?, updated_at = ? WHERE id = ?",
    )
    .run(businessId, nowIso(), CONNECTION_ID);
  return business;
}

/** Disconnect: deletes the stored app secret and tokens. Imported records stay. */
export function deleteConnection(sqlite: SqliteDatabase): boolean {
  sqlite.prepare("DELETE FROM freshbooks_oauth_states").run();
  const result = sqlite
    .prepare("DELETE FROM freshbooks_connections WHERE id = ?")
    .run(CONNECTION_ID) as { changes?: number };
  return Boolean(result.changes);
}

/** Opens the sealed secrets. Throws CredentialsUnavailableError when they can't be decrypted. */
export function loadCredentials(sqlite: SqliteDatabase): FreshBooksCredentials | null {
  const row = readRow(sqlite);
  if (!row) return null;
  const unreadable = () =>
    new CredentialsUnavailableError(
      "The stored FreshBooks credentials can't be decrypted (was SETTINGS_ENCRYPTION_KEY changed or removed?). Disconnect and connect FreshBooks again.",
    );
  const clientSecret = openSecret(row.client_secret);
  if (clientSecret === null) throw unreadable();
  let tokens: FreshBooksTokens | null = null;
  if (row.access_token) {
    const accessToken = openSecret(row.access_token);
    const refreshToken = row.refresh_token ? openSecret(row.refresh_token) : null;
    if (accessToken === null || (row.refresh_token && refreshToken === null)) throw unreadable();
    tokens = { accessToken, refreshToken, expiresAt: row.token_expires_at, scope: row.scope };
  }
  return {
    clientId: row.client_id,
    clientSecret,
    redirectUri: row.redirect_uri,
    tokens,
    businesses: parseBusinesses(row.businesses_json),
    selectedBusinessId: row.selected_business_id,
  };
}

// ---------------------------------------------------------------------------
// OAuth state: random, stored hashed, bound to the session, single-use, expiring.
// ---------------------------------------------------------------------------

export function createOAuthState(
  sqlite: SqliteDatabase,
  session: { userSourceId: string; token: string },
  now = Date.now(),
): string {
  sqlite.prepare("DELETE FROM freshbooks_oauth_states WHERE expires_at <= ?").run(now);
  const state = randomToken(32);
  sqlite
    .prepare(
      `INSERT INTO freshbooks_oauth_states (state_hash, user_source_id, session_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      sha256Hex(state),
      session.userSourceId,
      sha256Hex(session.token),
      now + OAUTH_STATE_TTL_MS,
      new Date(now).toISOString(),
    );
  return state;
}

/**
 * Consumes a state: it is deleted whether or not it matches, so it can never be used twice. Valid
 * only for the same user and session that created it, before it expires.
 */
export function consumeOAuthState(
  sqlite: SqliteDatabase,
  state: string,
  session: { userSourceId: string; token: string },
  now = Date.now(),
): boolean {
  if (!state) return false;
  const hash = sha256Hex(state);
  const row = sqlite
    .prepare(
      "SELECT user_source_id, session_hash, expires_at FROM freshbooks_oauth_states WHERE state_hash = ?",
    )
    .get(hash) as { user_source_id: string; session_hash: string; expires_at: number } | undefined;
  if (!row) return false;
  sqlite.prepare("DELETE FROM freshbooks_oauth_states WHERE state_hash = ?").run(hash);
  return (
    row.expires_at > now &&
    row.user_source_id === session.userSourceId &&
    row.session_hash === sha256Hex(session.token)
  );
}
