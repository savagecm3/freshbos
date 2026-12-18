/**
 * Small helpers shared by the Worker routes and the Durable Object for the MCP endpoint's OAuth:
 * the public origin of a request and the `WWW-Authenticate` challenge on a 401 (RFC 9728), which
 * points MCP clients at the protected resource metadata Better Auth serves.
 */
export const MCP_PATH = "/api/mcp";

/** The public origin of a request (https when a TLS proxy says so). */
export function originOf(requestUrl: string, forwardedProto?: string | null): string {
  const url = new URL(requestUrl);
  if (url.protocol === "http:" && forwardedProto === "https") url.protocol = "https:";
  return url.origin;
}

/** `WWW-Authenticate` for a 401 from /api/mcp. */
export function mcpChallenge(origin: string, opts: { invalidToken?: boolean } = {}): string {
  const parts = [
    `resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"`,
    `scope="mcp:read mcp:write"`,
  ];
  if (opts.invalidToken)
    parts.push(
      'error="invalid_token"',
      'error_description="The access token is invalid or expired"',
    );
  return `Bearer ${parts.join(", ")}`;
}
