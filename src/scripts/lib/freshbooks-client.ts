/**
 * FreshBooks API client for the CLI export (the advanced/offline import path). The HTTP client,
 * retries, backoff and token refresh are shared with the in-app import
 * (src/server/freshbooks/client.ts); this file only adds the CLI's token file: an expired access
 * token is refreshed with the refresh token in FRESHBOOKS_TOKEN_PATH and the client id/secret, and
 * the new token is written back, so long exports survive the 12-hour token lifetime.
 */
import crypto from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { AppConfig } from "./config";
import {
  FreshBooksClient as SharedFreshBooksClient,
  FRESHBOOKS_TOKEN_URL,
} from "../../server/freshbooks/client";

export type { FreshBooksPage } from "../../server/freshbooks/client";

export class FreshBooksClient extends SharedFreshBooksClient {
  constructor(config: AppConfig & { freshBooksAccessToken: string }) {
    let accessToken = config.freshBooksAccessToken;
    super({
      accessToken: () => accessToken,
      // Read at request time: export-freshbooks.ts fills these in from /users/me after construction.
      ids: {
        get accountId() {
          return config.freshBooksAccountId;
        },
        get businessId() {
          return config.freshBooksBusinessId;
        },
        get businessUuid() {
          return config.freshBooksBusinessUuid;
        },
      },
      refresh: async () => {
        const next = await refreshFromTokenFile(config);
        if (next) accessToken = next;
        return next;
      },
      log: (message) => console.log(message),
    });
  }
}

/** Exchange the saved refresh token for a new access token and save it. */
async function refreshFromTokenFile(config: AppConfig): Promise<string | null> {
  const {
    freshBooksClientId: clientId,
    freshBooksClientSecret: clientSecret,
    freshBooksTokenPath: tokenPath,
  } = config;
  if (!clientId || !clientSecret) return null;

  let saved: { refresh_token?: string } = {};
  try {
    saved = JSON.parse(await readFile(tokenPath, "utf-8")) as { refresh_token?: string };
  } catch {
    return null;
  }
  if (!saved.refresh_token) return null;

  const response = await fetch(FRESHBOOKS_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: saved.refresh_token,
      redirect_uri: config.freshBooksRedirectUri,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) return null;
  const token = (await response.json()) as { access_token?: string };
  if (!token.access_token) return null;

  // Keep the raw token response: `pnpm run freshbooks:token` writes the same shape.
  await writeFile(tokenPath, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
  return token.access_token;
}

export function createChecksum(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
