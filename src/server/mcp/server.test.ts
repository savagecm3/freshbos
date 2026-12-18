/**
 * End-to-end tests for Personal Access Tokens (/api/auth/tokens) and the MCP Streamable HTTP
 * endpoint (/api/mcp), through the real Start route handlers and DO ops against in-memory SQLite.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { MCP_PROTOCOL_VERSION } from "./server";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function mcpPost(app: ReturnType<typeof createTestApp>, body: unknown, token?: string) {
  return app.request("POST", "/api/mcp", body, {
    Cookie: "",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
}

describe("personal access tokens (/api/auth/tokens)", () => {
  it("creates, lists, uses, and revokes a personal access token", async () => {
    const app = await setupOwner();

    const created = await app.request("POST", "/api/auth/tokens", {
      name: "Claude Desktop",
      readOnly: false,
    });
    expect(created.status).toBe(201);
    expect(created.json.ok).toBe(true);
    expect(created.json.token).toMatch(/^fbos_[A-Za-z0-9_-]+$/);
    expect(created.json.data).toMatchObject({
      name: "Claude Desktop",
      readOnly: false,
    });
    const rawToken: string = created.json.token;
    const tokenId: string = created.json.data.id;

    // Listing never returns the raw secret, only the prefix.
    const listed = await app.request("GET", "/api/auth/tokens");
    expect(listed.status).toBe(200);
    expect(listed.json.data).toHaveLength(1);
    expect(listed.json.data[0].id).toBe(tokenId);
    expect(JSON.stringify(listed.json)).not.toContain(rawToken);

    // Token authenticates REST API requests without a cookie.
    const profile = await app.request("GET", "/api/business-profile", undefined, {
      Cookie: "",
      Authorization: `Bearer ${rawToken}`,
    });
    expect(profile.status).toBe(200);
    expect(profile.json.name).toBe(TEST_BUSINESS.name);

    // An API token cannot mint or revoke other API tokens.
    const mintAttempt = await app.request(
      "POST",
      "/api/auth/tokens",
      { name: "Nested" },
      { Cookie: "", Authorization: `Bearer ${rawToken}` },
    );
    expect(mintAttempt.status).toBe(403);

    const revokeAttempt = await app.request("DELETE", `/api/auth/tokens/${tokenId}`, undefined, {
      Cookie: "",
      Authorization: `Bearer ${rawToken}`,
    });
    expect(revokeAttempt.status).toBe(403);

    // Revoking from the signed-in session immediately invalidates the token.
    const revoked = await app.request("DELETE", `/api/auth/tokens/${tokenId}`);
    expect(revoked.status).toBe(200);

    const afterRevoke = await app.request("GET", "/api/business-profile", undefined, {
      Cookie: "",
      Authorization: `Bearer ${rawToken}`,
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("blocks mutating REST calls when using a read-only token", async () => {
    const app = await setupOwner();
    const created = await app.request("POST", "/api/auth/tokens", {
      name: "Read Only",
      readOnly: true,
    });
    expect(created.status).toBe(201);
    const token: string = created.json.token;

    const getRes = await app.request("GET", "/api/resources/clients", undefined, {
      Cookie: "",
      Authorization: `Bearer ${token}`,
    });
    expect(getRes.status).toBe(200);

    const postRes = await app.request(
      "POST",
      "/api/resources/clients",
      { organization: "Blocked Corp" },
      { Cookie: "", Authorization: `Bearer ${token}` },
    );
    expect(postRes.status).toBe(403);
    expect(postRes.json.error).toMatch(/read-only/i);
  });
});

describe("MCP server (/api/mcp)", () => {
  it("requires authentication and sets WWW-Authenticate on 401", async () => {
    const app = await setupOwner();
    const res = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("handles initialize, notifications, ping, batch requests, and JSON-RPC errors", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "MCP Client" })).json;

    const init = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "test" } },
      },
      token,
    );
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-protocol-version")).toBe(MCP_PROTOCOL_VERSION);
    expect(init.json).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "freshbos" },
      },
    });

    // Notification returns 202 Accepted with empty body.
    const notif = await mcpPost(
      app,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      token,
    );
    expect(notif.status).toBe(202);

    // Batch request with ping + unknown method.
    const batch = await mcpPost(
      app,
      [
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "does/not/exist" },
      ],
      token,
    );
    expect(batch.status).toBe(200);
    expect(batch.json).toEqual([
      { jsonrpc: "2.0", id: 2, result: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        error: { code: -32601, message: "Method not found: does/not/exist" },
      },
    ]);

    // GET /api/mcp returns 405 Method Not Allowed.
    const getRes = await app.request("GET", "/api/mcp", undefined, {
      Cookie: "",
      Authorization: `Bearer ${token}`,
    });
    expect(getRes.status).toBe(405);
  });

  it("executes business, client, invoice, expense, and report tools end-to-end", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;

    // tools/list includes both read and write tools for an owner with a read-write token.
    const listRes = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    expect(listRes.status).toBe(200);
    const toolNames: string[] = listRes.json.result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(toolNames).toContain("get_business_profile");
    expect(toolNames).toContain("create_client");
    expect(toolNames).toContain("create_invoice");
    expect(toolNames).toContain("run_report");

    // Create a client via MCP.
    const createClient = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_client",
          arguments: {
            data: {
              organization: "Acme Widgets",
              email: "billing@example.com",
              currencyCode: "USD",
            },
          },
        },
      },
      token,
    );
    expect(createClient.status).toBe(200);
    expect(createClient.json.result.isError).toBeUndefined();
    const clientPayload = JSON.parse(createClient.json.result.content[0].text);
    const clientId = clientPayload.data.sourceId;
    expect(clientId).toBeTruthy();

    // List clients via MCP.
    const listClients = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_clients", arguments: { q: "Acme" } },
      },
      token,
    );
    const clientsPayload = JSON.parse(listClients.json.result.content[0].text);
    expect(clientsPayload.data).toHaveLength(1);
    expect(clientsPayload.data[0].organization).toBe("Acme Widgets");

    // Create an expense via MCP.
    const createExpense = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "create_expense",
          arguments: {
            vendor: "Cloud Hosting",
            amount: 42.5,
            date: "2026-06-01",
            currencyCode: "USD",
            notes: "Monthly server",
          },
        },
      },
      token,
    );
    expect(createExpense.json.result.isError).toBeUndefined();

    // Run Profit & Loss report via MCP.
    const pnl = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "run_report",
          arguments: { type: "profit-loss", start: "2026-01-01", end: "2026-12-31" },
        },
      },
      token,
    );
    expect(pnl.json.result.isError).toBeUndefined();
    const reportData = JSON.parse(pnl.json.result.content[0].text);
    expect(reportData.type).toBe("profit-loss");

    // Blocked identity/settings tables cannot be accessed via list_resources.
    const blocked = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "list_resources", arguments: { resource: "users" } },
      },
      token,
    );
    expect(blocked.json.result.isError).toBe(true);
  });

  it("enforces read-only tokens and role-based permissions in MCP", async () => {
    const app = await setupOwner();

    // Read-only owner token hides write tools and rejects direct write calls.
    const { token: roToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "RO", readOnly: true })
    ).json;
    const roList = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, roToken);
    const roNames: string[] = roList.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(roNames).toContain("list_clients");
    expect(roNames).not.toContain("create_client");
    expect(roNames).not.toContain("delete_resource");

    const roWrite = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create_client", arguments: { data: { organization: "Nope" } } },
      },
      roToken,
    );
    expect(roWrite.json.result.isError).toBe(true);
    expect(roWrite.json.result.content[0].text).toMatch(/read-only/i);

    // Invite a contractor, activate them, sign in as them, and mint a contractor token.
    const invited = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Dev",
      email: "casey@example.com",
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    const inviteToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;

    app.setCookie("");
    const accepted = await app.request("POST", "/api/auth/reset-password", {
      token: inviteToken,
      password: "ContractorPassword123!",
    });
    expect(accepted.status).toBe(200);

    const contractorTokenRes = await app.request("POST", "/api/auth/tokens", {
      name: "Contractor MCP",
    });
    expect(contractorTokenRes.status).toBe(201);
    const contractorToken: string = contractorTokenRes.json.token;

    // Contractor can list time entries, but cannot run financial reports or list clients.
    const cList = await mcpPost(
      app,
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      contractorToken,
    );
    const cNames: string[] = cList.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(cNames).toContain("list_time_entries");
    expect(cNames).not.toContain("run_report");
    expect(cNames).not.toContain("create_invoice");

    const forbidden = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "run_report", arguments: { type: "profit-loss" } },
      },
      contractorToken,
    );
    expect(forbidden.json.result.isError).toBe(true);
  });

  it("exposes MCP resources (business, dashboard, schema catalog)", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Resources" })).json;

    const listed = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "resources/list" }, token);
    expect(listed.status).toBe(200);
    const uris = listed.json.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toEqual([
      "freshbos://business",
      "freshbos://dashboard",
      "freshbos://schema/resources",
    ]);

    const schemaRead = await mcpPost(
      app,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "freshbos://schema/resources" },
      },
      token,
    );
    expect(schemaRead.status).toBe(200);
    const parsed = JSON.parse(schemaRead.json.result.contents[0].text);
    expect(parsed.resources).toContain("invoices");
    expect(parsed.reports).toContain("profit-loss");
  });
});
