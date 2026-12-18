import { createFileRoute } from "@tanstack/react-router";
import { McpSettingsPage } from "../../client/pages/mcp-settings";

// No permission module: every member manages their own API tokens (see mcp-settings.tsx).
export const Route = createFileRoute("/settings/mcp")({ component: McpSettingsPage });
