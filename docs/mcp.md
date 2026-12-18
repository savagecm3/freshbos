# MCP (Model Context Protocol) Server

Freshbos includes a built-in stateless **Streamable HTTP** MCP server at `/api/mcp`. You can connect AI assistants (Claude on the web, desktop and mobile, Claude Code, Cursor, or any MCP-compatible client) directly to your self-hosted Freshbos deployment to inspect your books, run financial reports, create invoices, log expenses, and track time.

There are two ways to authenticate:

- **Sign in with OAuth**: for Claude's custom connectors (claude.ai, Claude Desktop, Claude mobile) and other clients that support MCP authorization. You approve the app in Freshbos; there is no token to copy.
- **Personal access token** (`fbos_...`): for Claude Code, Cursor, scripts and clients without OAuth.

## Add Freshbos to Claude (web and mobile)

Claude connects to your server from Anthropic's infrastructure, so your Freshbos must be reachable on the public internet over HTTPS (a `workers.dev` address or your custom domain both work).

1. In Claude on the web, open **Customize → Connectors** (claude.ai/customize/connectors), select **Add**, then **Add custom connector**. On a Team or Enterprise plan, an Owner adds it under **Organization settings → Connectors** instead, and each member then connects with their own Freshbos account.
2. Enter your MCP endpoint, for example `https://your-freshbos.workers.dev/api/mcp`, and a name such as `Freshbos`. Keep the sign-in settings Claude detects (**OAuth**, with Claude's own OAuth client). Click **Add**.
3. Click **Connect**. Claude opens Freshbos; sign in if you aren't already.
4. On the consent screen, check the app name and the host it sends you back to (`claude.ai`), tick **Read-only** if you only want Claude to look things up and run reports, and click **Allow**.

That's it. The connector then works in Claude Desktop and the Claude mobile apps too (connectors are added on the web). You'll find the connection under **Settings → API & MCP Server → Connected apps**, where you can disconnect it at any time.

Claude Code can sign in the same way: `claude mcp add --transport http freshbos https://your-freshbos.workers.dev/api/mcp`, then run `/mcp` in Claude Code and choose **Authenticate**.

### How it works

Sign-in for MCP clients uses [Better Auth](https://www.better-auth.com)'s OAuth 2.1 provider (`@better-auth/mcp`), running inside the same Durable Object and SQLite database as the rest of Freshbos (no extra binding):

- An unauthenticated request to `/api/mcp` gets `401` with `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/api/mcp"` ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)).
- The issuer is `https://<host>/api/auth`. Its metadata is at `/.well-known/oauth-authorization-server/api/auth` ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)), and the endpoints are `/api/auth/oauth2/authorize`, `/api/auth/oauth2/token`, `/api/auth/oauth2/register` and `/api/auth/oauth2/revoke`. The sign-in and consent page is `/oauth/consent`.
- Clients identify themselves with a [Client ID Metadata Document](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#client-id-metadata-documents) (an `https://` client_id; fetched only from public host names, without redirects, in 5 seconds and 16 KB at most) or register with Dynamic Client Registration ([RFC 7591](https://www.rfc-editor.org/rfc/rfc7591), public clients, rate limited).
- Authorization code with PKCE (`S256`). Redirect URIs must be registered exactly; loopback redirects (`http://localhost:<port>/…`, `http://127.0.0.1:<port>/…`) match on any port.
- Access tokens are short-lived JWTs bound to `https://<host>/api/mcp`, and only work there. Refresh tokens rotate on every use (a retry within 30 seconds gets the same answer; a later replay is refused).
- Scopes: `mcp:read` and `mcp:write`. A connection approved as read-only has no `mcp:write` and can't use write tools.
- A token acts as the member who approved it, with their role and module permissions, exactly like a personal access token. Disconnecting the app, or suspending the member, stops its tokens at once.

## Personal access tokens

1. Sign in to Freshbos and open **Settings → API & MCP Server** (`/settings/mcp`).
2. Create a **Personal Access Token** (`fbos_...`).
   - Optionally check **Read-only** if you only want the assistant to query data and run reports without creating, editing, or deleting records.
   - Optionally set an expiry in days.
   - Copy the token when created — only its SHA-256 hash is stored in the database, so it is shown once.
3. Pass the token in the `Authorization: Bearer fbos_...` header when configuring your MCP client.

### Permissions & Safeguards

- **RBAC inheritance**: Every token, and every app connected with OAuth, belongs to the team member who created or approved it and enforces the same role and module permissions as the web UI and REST API.
- **Read-only tokens**: Write tools are hidden from `tools/list` and blocked at execution time if invoked directly.
- **Blocked tables**: Identity, credential, session, and raw settings tables (`users`, `memberships`, `businessSettings`, etc.) are never accessible via MCP.
- **Token management**: Personal access tokens cannot mint or revoke other tokens, approve OAuth requests or manage connected apps; that only works from a signed-in browser session.
- **Connected apps**: Disconnecting an app in **Settings → API & MCP Server** revokes its tokens at once. Removing a team member disconnects their apps. Backups leave connected apps out, so apps connect again after a restore.

## Client Configuration

### Generic MCP JSON (Cursor, Claude Desktop, Windsurf, etc.)

```json
{
  "mcpServers": {
    "freshbos": {
      "url": "https://your-freshbos.workers.dev/api/mcp",
      "headers": {
        "Authorization": "Bearer fbos_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

### Claude Code

```sh
claude mcp add --transport http freshbos https://your-freshbos.workers.dev/api/mcp \
  --header "Authorization: Bearer fbos_YOUR_TOKEN_HERE"
```

### Quick test with `curl`

```sh
curl -sS -X POST https://your-freshbos.workers.dev/api/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer fbos_YOUR_TOKEN_HERE" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Available Tools

### Overview & Financial Reports

- `get_business_profile` — business name, currency, address, timezone, tax settings
- `get_dashboard_summary` — outstanding invoices, P&L by month, spending by category, unbilled time
- `run_report` — run any Freshbos report (`profit-loss`, `balance-sheet`, `cash-flow`, `tax-summary`, `trial-balance`, `general-ledger`, `account-balances`, `expense-report`, `revenue-by-client`, `invoice-details`, `payments-collected`, `accounts-aging`, `accounts-payable-aging`, `item-sales`, `time-entry-details`, `project-profitability`, `team-utilization`, `retainer-summary`, `recurring-revenue`, `bank-reconciliation`, `audit-log`, etc.)

### Clients

- `list_clients`, `get_client`, `create_client`, `update_client`

### Invoices & Estimates

- `list_invoices`, `get_invoice`, `create_invoice`, `update_invoice`, `invoice_action`
- `list_estimates`, `get_estimate`, `create_estimate`, `update_estimate`

### Expenses & Payments

- `list_expenses`, `get_expense`, `create_expense`, `update_expense`, `find_duplicate_expenses`
- `list_payments`, `create_payment`

### Projects & Time Tracking

- `list_projects`, `create_project`, `list_time_entries`, `create_time_entry`

### Generic Resources

- `list_resources`, `get_resource`, `create_resource`, `update_resource`, `delete_resource` — supports `items`, `taxes`, `expenseCategories`, `bills`, `billVendors`, `creditNotes`, `recurringProfiles`, `retainers`, `journalEntryAccounts`, `manualJournalEntries`, `bankConnections`, `bankTransactions`, `otherIncomes`, and more.

## MCP Resources

- `freshbos://business` — business profile JSON
- `freshbos://dashboard` — dashboard summary JSON
- `freshbos://schema/resources` — catalog of supported resource names and report types
