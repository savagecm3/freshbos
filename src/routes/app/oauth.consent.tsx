import { createFileRoute } from "@tanstack/react-router";
import { OAuthConsentPage } from "../../client/pages/oauth-consent";

// Sign-in and consent for MCP clients connecting with OAuth (docs/mcp.md). No permission module: every member
// may connect apps to their own account.
export const Route = createFileRoute("/oauth/consent")({ component: OAuthConsentPage });
