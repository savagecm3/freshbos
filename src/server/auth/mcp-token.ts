/**
 * OAuth access tokens for /api/mcp, issued by Better Auth's MCP plugin to connected apps (Claude
 * and other MCP clients). They are JWTs signed with the instance's key and bound to this origin's
 * MCP resource. Besides the signature, issuer, audience and expiry, a token only works while the
 * member's consent for that app exists: disconnecting the app in Settings deletes it, which cuts
 * off its access tokens at once rather than when they expire.
 */
import { requireMcpAuth } from "@better-auth/mcp";
import type { AppServices } from "../app-context";
import { MCP_WRITE_SCOPE } from "./better-auth";
import { authFor } from "./handler";

export type McpGrant = {
  userSourceId: string;
  clientId: string;
  /** No `mcp:write` scope: write tools are hidden and refused. */
  readOnly: boolean;
};

export function looksLikeJwt(token: string): boolean {
  return /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(token);
}

function parseScopes(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((s): s is string => typeof s === "string");
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === "string");
  } catch {
    // space-separated
  }
  return value.split(/\s+/).filter(Boolean);
}

/** Verifies an MCP access token for `origin`. Null when it isn't valid for this server. */
export async function verifyMcpAccessToken(
  services: AppServices,
  origin: string,
  token: string,
): Promise<McpGrant | null> {
  if (!looksLikeJwt(token)) return null;
  const auth = authFor(services, origin);
  let claims: Record<string, unknown> | null = null;
  const check = requireMcpAuth(
    auth,
    (_request, verified) => {
      claims = verified as Record<string, unknown>;
      return new Response(null, { status: 204 });
    },
    { resource: `${origin}/api/mcp` },
  );
  const res = await check(
    new Request(`${origin}/api/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  const verified = claims as Record<string, unknown> | null;
  if (res.status !== 204 || !verified) return null;
  const userSourceId = typeof verified.sub === "string" ? verified.sub : null;
  const clientId =
    typeof verified.azp === "string"
      ? verified.azp
      : typeof verified.client_id === "string"
        ? verified.client_id
        : null;
  if (!userSourceId || !clientId) return null;
  const consent = services.sqlite
    .prepare(
      `SELECT c.scopes FROM oauth_consent c JOIN oauth_client o ON o.client_id = c.client_id
       WHERE c.user_id = ? AND c.client_id = ? AND (o.disabled IS NULL OR o.disabled = 0)`,
    )
    .get(userSourceId, clientId) as { scopes?: string } | undefined;
  if (!consent) return null;
  const granted = new Set(parseScopes(verified.scope));
  const consented = new Set(parseScopes(consent.scopes));
  return {
    userSourceId,
    clientId,
    readOnly: !(granted.has(MCP_WRITE_SCOPE) && consented.has(MCP_WRITE_SCOPE)),
  };
}
