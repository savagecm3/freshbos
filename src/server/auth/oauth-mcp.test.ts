/**
 * OAuth for the MCP endpoint, end to end through the real routes, the Durable Object ops and
 * Better Auth's MCP plugin: discovery, Dynamic Client Registration, Client ID Metadata Documents,
 * sign-in and consent, PKCE, refresh rotation, revocation and the checks around them. Simulates
 * what Claude does when a custom connector is added
 * (https://claude.com/docs/connectors/building/authentication.md).
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { handleWellKnown } from "./forward";

const ORIGIN = "https://books.example.com";
const RESOURCE = `${ORIGIN}/api/mcp`;
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CIMD_URL = "https://claude.example.net/oauth/mcp-client-metadata";

type App = ReturnType<typeof createTestApp>;
let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

// Rate limits are per process; give each request its own address unless a test needs one.
let ipCounter = 0;
const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

async function setupOwner(options: Parameters<typeof createTestApp>[1] = {}) {
  t = createTestApp({}, options);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "cf-connecting-ip": nextIp() },
  );
  expect(res.status).toBe(200);
  return t;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** A request without the signed-in member's cookie (what Claude's servers send). */
async function raw(app: App, path: string, init: RequestInit & { ip?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", init.ip ?? nextIp());
  const url = path.startsWith("http") ? path : `${ORIGIN}${path}`;
  const res = await app.app.request(url, { ...init, headers });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json, headers: res.headers };
}

async function register(app: App, body: unknown, ip?: string) {
  return raw(app, "/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ip,
  });
}

async function tokenRequest(app: App, form: Record<string, string>) {
  return raw(app, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
}

/** Registers a client the way Claude does (DCR) and returns its id. */
async function registerClaude(app: App, redirectUris = [CLAUDE_CALLBACK]) {
  const res = await register(app, {
    client_name: "Claude",
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.client_id as string;
}

type AuthorizeOptions = {
  clientId: string;
  redirectUri?: string;
  challenge?: string;
  method?: string;
  scope?: string;
  state?: string;
  resource?: string;
};

function authorizeQuery(o: AuthorizeOptions): string {
  return new URLSearchParams({
    response_type: "code",
    client_id: o.clientId,
    redirect_uri: o.redirectUri ?? CLAUDE_CALLBACK,
    code_challenge: o.challenge ?? pkce().challenge,
    code_challenge_method: o.method ?? "S256",
    state: o.state ?? "state-123",
    scope: o.scope ?? "mcp:read mcp:write offline_access",
    resource: o.resource ?? RESOURCE,
  }).toString();
}

/** The authorization request, in the signed-in member's browser. */
async function authorize(app: App, o: AuthorizeOptions) {
  const res = await app.request("GET", `/api/auth/oauth2/authorize?${authorizeQuery(o)}`);
  const location = res.headers.get("location");
  return {
    status: res.status,
    location: location ? new URL(location, ORIGIN) : null,
    json: res.json,
  };
}

/** Consent on /oauth/consent: what the page posts. */
async function consent(app: App, location: URL, accept: boolean, scope?: string) {
  return app.request("POST", "/api/auth/oauth2/consent", {
    accept,
    ...(scope ? { scope } : {}),
    oauth_query: location.search.slice(1),
  });
}

/** Authorize + consent + code exchange. */
async function connect(
  app: App,
  clientId: string,
  opts: { readOnly?: boolean; scope?: string; redirectUri?: string } = {},
) {
  const { verifier, challenge } = pkce();
  const redirectUri = opts.redirectUri ?? CLAUDE_CALLBACK;
  const scope = opts.scope ?? "mcp:read mcp:write offline_access";
  const az = await authorize(app, { clientId, challenge, scope, redirectUri });
  expect(az.status, JSON.stringify(az.json)).toBe(302);
  expect(az.location?.pathname).toBe("/oauth/consent");
  const granted = opts.readOnly
    ? scope
        .split(" ")
        .filter((s) => s !== "mcp:write")
        .join(" ")
    : scope;
  const approved = await consent(app, az.location!, true, granted);
  expect(approved.status, JSON.stringify(approved.json)).toBe(200);
  const redirect = new URL(approved.json.url);
  const code = redirect.searchParams.get("code")!;
  expect(code).toBeTruthy();
  const tokens = await tokenRequest(app, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId,
    resource: RESOURCE,
  });
  expect(tokens.status, JSON.stringify(tokens.json)).toBe(200);
  return { tokens: tokens.json, code, verifier, redirectUri };
}

async function mcp(app: App, token: string, body: unknown) {
  return raw(app, "/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

const toolsList = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const toolNames = (res: { json: any }) =>
  (res.json.result.tools as Array<{ name: string }>).map((tool) => tool.name);

async function inviteContractor(app: App) {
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
}

describe("OAuth discovery", () => {
  it("serves protected resource and authorization server metadata at the site root", async () => {
    const app = await setupOwner();
    // The Worker entry (src/server.ts) hands these root paths to Better Auth.
    const wellKnown = async (path: string) => {
      const res = await handleWellKnown(new Request(`${ORIGIN}${path}`))!;
      return { status: res.status, json: (await res.json()) as any };
    };
    expect(handleWellKnown(new Request(`${ORIGIN}/.well-known/security.txt`))).toBeNull();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/api/mcp",
    ]) {
      const prm = await wellKnown(path);
      expect(prm.status, path).toBe(200);
      expect(prm.json).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [`${ORIGIN}/api/auth`],
      });
      // Claude asks for these scopes when the 401 names none.
      expect(prm.json.scopes_supported).toEqual(["mcp:read", "mcp:write"]);
    }
    // RFC 8414 location for the issuer https://books.example.com/api/auth.
    const as = await wellKnown("/.well-known/oauth-authorization-server/api/auth");
    expect(as.status).toBe(200);
    expect(as.json).toMatchObject({
      issuer: `${ORIGIN}/api/auth`,
      authorization_endpoint: `${ORIGIN}/api/auth/oauth2/authorize`,
      token_endpoint: `${ORIGIN}/api/auth/oauth2/token`,
      registration_endpoint: `${ORIGIN}/api/auth/oauth2/register`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
    expect(as.json.token_endpoint_auth_methods_supported).toContain("none");
    expect(as.json.scopes_supported).toEqual(
      expect.arrayContaining(["mcp:read", "mcp:write", "offline_access"]),
    );
  });

  it("answers an unauthenticated MCP request with 401 and a resource_metadata pointer", async () => {
    const app = await setupOwner();
    const res = await raw(app, "/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate")!;
    expect(challenge).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    expect(challenge).not.toContain("invalid_token");

    const bad = await mcp(app, "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.c2ln", toolsList);
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("keeps Better Auth's other endpoints closed", async () => {
    const app = await setupOwner();
    for (const [method, path] of [
      ["POST", "/api/auth/sign-up/email"],
      ["POST", "/api/auth/sign-in/email"],
      ["POST", "/api/auth/oauth2/create-client"],
      ["GET", "/api/auth/oauth2/get-clients"],
      ["POST", "/api/auth/update-user"],
      ["GET", "/api/auth/list-sessions"],
    ]) {
      const res = await app.request(method, path, method === "POST" ? {} : undefined);
      expect(res.status, path).toBe(404);
    }
  });
});

describe("OAuth authorization code flow", () => {
  it("connects like Claude: register, sign in, consent, exchange, call MCP, refresh", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);

    // Signed out, the authorization endpoint sends the browser to sign in first.
    const cookie = app.getCookie();
    app.setCookie("");
    const signedOut = await authorize(app, { clientId });
    expect(signedOut.status).toBe(302);
    expect(signedOut.location?.pathname).toBe("/oauth/consent");
    app.setCookie(cookie);

    const { tokens, code } = await connect(app, clientId);
    expect(tokens).toMatchObject({ token_type: "Bearer" });
    expect(tokens.scope.split(" ")).toEqual(expect.arrayContaining(["mcp:read", "mcp:write"]));
    expect(tokens.refresh_token).toBeTruthy();

    // Codes and tokens aren't stored in plain text.
    const dump = JSON.stringify([
      app.sqlite.prepare("SELECT * FROM oauth_refresh_token").all(),
      app.sqlite.prepare("SELECT * FROM oauth_access_token").all(),
      app.sqlite.prepare("SELECT * FROM auth_verification").all(),
    ]);
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(tokens.refresh_token);

    const listed = await mcp(app, tokens.access_token, toolsList);
    expect(listed.status).toBe(200);
    expect(toolNames(listed)).toContain("create_client");

    const refreshed = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(refreshed.status, JSON.stringify(refreshed.json)).toBe(200);
    expect(refreshed.json.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcp(app, refreshed.json.access_token, toolsList)).status).toBe(200);

    const apps = await app.request("GET", "/api/auth/connected-apps");
    expect(apps.status).toBe(200);
    expect(apps.json.data).toHaveLength(1);
    expect(apps.json.data[0]).toMatchObject({
      clientName: "Claude",
      redirectHost: "claude.ai",
      readOnly: false,
    });
  });

  it("rotates refresh tokens: a retry right away gets the same answer, a later replay is refused", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const form = {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: RESOURCE,
    };
    const first = await tokenRequest(app, form);
    expect(first.status).toBe(200);
    // Claude retries a refresh whose answer it lost: within 30 seconds it gets the same tokens.
    const retry = await tokenRequest(app, form);
    expect(retry.status).toBe(200);
    expect(retry.json.refresh_token).toBe(first.json.refresh_token);

    // Later, the rotated token is a stolen copy.
    app.sqlite
      .prepare("UPDATE oauth_refresh_token SET rotation_replay_expires_at = ?")
      .run(Date.now() - 1000);
    const replay = await tokenRequest(app, form);
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe("invalid_grant");
  });

  it("rejects a wrong PKCE verifier", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { challenge } = pkce();
    const az = await authorize(app, { clientId, challenge });
    const approved = await consent(app, az.location!, true);
    const code = new URL(approved.json.url).searchParams.get("code")!;
    const wrong = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: pkce().verifier,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe("invalid_grant");
  });

  it("requires S256 PKCE", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    for (const o of [
      { clientId, method: "plain" },
      { clientId, challenge: "" },
    ]) {
      const az = await authorize(app, o);
      const location = az.location;
      const error = location?.searchParams.get("error") ?? az.json.error;
      expect(error, JSON.stringify(o)).toBeTruthy();
      expect(location?.pathname ?? "").not.toBe("/oauth/consent");
    }
  });

  it("only sends codes to registered redirect URIs", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    for (const redirectUri of [
      "https://evil.example.org/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback/extra",
      "http://localhost:4000/callback",
    ]) {
      const az = await authorize(app, { clientId, redirectUri });
      // Never redirected to the unregistered address.
      expect(az.location?.origin ?? "", redirectUri).not.toBe(new URL(redirectUri).origin);
      expect(az.location?.pathname ?? "").not.toBe("/oauth/consent");
    }

    // The token request must repeat the authorization request's redirect_uri.
    const { verifier, challenge } = pkce();
    const az = await authorize(app, { clientId, challenge });
    const approved = await consent(app, az.location!, true);
    const code = new URL(approved.json.url).searchParams.get("code")!;
    const mismatch = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://claude.ai/other",
      code_verifier: verifier,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(mismatch.status).toBe(400);
  });

  it("accepts Claude Code's loopback redirects on any port", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app, [
      "http://localhost/callback",
      "http://127.0.0.1/callback",
    ]);
    const { tokens } = await connect(app, clientId, {
      redirectUri: "http://127.0.0.1:4567/callback",
    });
    expect(tokens.access_token).toBeTruthy();
    const localhost = await authorize(app, {
      clientId,
      redirectUri: "http://localhost:51234/callback",
    });
    // Already approved for this app, so the code comes straight back to the new port.
    expect(localhost.location?.host).toBe("localhost:51234");
    expect(localhost.location?.searchParams.get("code")).toBeTruthy();
    const otherPath = await authorize(app, {
      clientId,
      redirectUri: "http://localhost:51234/other",
    });
    expect(otherPath.location?.pathname ?? "").not.toBe("/oauth/consent");
  });

  it("rejects a reused authorization code", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { code, verifier } = await connect(app, clientId);
    const again = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(again.status).toBe(400);
    expect(again.json.error).toBe("invalid_grant");
  });

  it("sends the member back with access_denied when they cancel", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const az = await authorize(app, { clientId, state: "xyz" });
    const denied = await consent(app, az.location!, false);
    const redirect = new URL(denied.json.url);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("xyz");
    expect(redirect.searchParams.get("code")).toBeNull();
  });

  it("rejects expired access and refresh tokens", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60 * 1000 });
    try {
      const expired = await mcp(app, tokens.access_token, toolsList);
      expect(expired.status).toBe(401);
      expect(expired.headers.get("www-authenticate")).toContain('error="invalid_token"');
    } finally {
      vi.useRealTimers();
    }
    app.sqlite.prepare("UPDATE oauth_refresh_token SET expires_at = ?").run(Date.now() - 1000);
    const expiredRefresh = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(expiredRefresh.json.error).toBe("invalid_grant");
  });
});

describe("OAuth access tokens", () => {
  it("read-only consent blocks write tools", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId, { readOnly: true });
    expect(tokens.scope).not.toContain("mcp:write");
    const names = toolNames(await mcp(app, tokens.access_token, toolsList));
    expect(names).toContain("list_clients");
    expect(names).not.toContain("create_client");
    const write = await mcp(app, tokens.access_token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_client", arguments: { data: { organization: "Nope Inc." } } },
    });
    expect(write.json.result.isError).toBe(true);
    expect(write.json.result.content[0].text).toMatch(/read-only/i);
    const apps = await app.request("GET", "/api/auth/connected-apps");
    expect(apps.json.data[0].readOnly).toBe(true);
  });

  it("only work on the MCP endpoint", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const auth = { Authorization: `Bearer ${tokens.access_token}`, Cookie: "" };
    expect((await app.request("GET", "/api/business-profile", undefined, auth)).status).toBe(401);
    expect((await app.request("POST", "/api/auth/tokens", { name: "Nested" }, auth)).status).toBe(
      401,
    );
    expect((await app.request("GET", "/api/auth/connected-apps", undefined, auth)).status).toBe(
      401,
    );
    // Refresh tokens are not access tokens.
    expect((await mcp(app, tokens.refresh_token, toolsList)).status).toBe(401);
  });

  it("disconnecting an app in Settings stops its tokens at once", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const apps = await app.request("GET", "/api/auth/connected-apps");
    const id = apps.json.data[0].id;
    expect((await app.request("DELETE", `/api/auth/connected-apps/${id}`)).status).toBe(200);
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(401);
    const refresh = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(refresh.json.error).toBe("invalid_grant");
    expect((await app.request("DELETE", `/api/auth/connected-apps/${id}`)).status).toBe(404);
    expect((await app.request("GET", "/api/auth/connected-apps")).json.data).toHaveLength(0);
  });

  it("act as the member who approved, and members can't see or revoke each other's apps", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const owner = await connect(app, clientId);
    const ownerCookie = app.getCookie();
    const ownerApps = (await app.request("GET", "/api/auth/connected-apps")).json.data;

    await inviteContractor(app);
    expect((await app.request("GET", "/api/auth/connected-apps")).json.data).toEqual([]);
    expect(
      (await app.request("DELETE", `/api/auth/connected-apps/${ownerApps[0].id}`)).status,
    ).toBe(404);
    expect((await mcp(app, owner.tokens.access_token, toolsList)).status).toBe(200);

    // The contractor's own connection carries the contractor's permissions.
    const contractor = await connect(app, clientId);
    const names = toolNames(await mcp(app, contractor.tokens.access_token, toolsList));
    expect(names).toContain("list_time_entries");
    expect(names).not.toContain("run_report");
    const report = await mcp(app, contractor.tokens.access_token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "run_report", arguments: { type: "profit-loss" } },
    });
    expect(report.json.result.isError).toBe(true);

    // Another client can't redeem the owner's refresh token.
    const otherClient = await registerClaude(app);
    const crossClient = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: owner.tokens.refresh_token,
      client_id: otherClient,
      resource: RESOURCE,
    });
    expect(crossClient.status).not.toBe(200);

    app.setCookie(ownerCookie);
    expect((await app.request("GET", "/api/auth/connected-apps")).json.data).toHaveLength(1);
  });

  it("stop working when the member is suspended", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    await inviteContractor(app);
    const contractor = await connect(app, clientId);
    expect((await mcp(app, contractor.tokens.access_token, toolsList)).status).toBe(200);
    app.sqlite
      .prepare(
        "UPDATE memberships SET raw_json = json_set(raw_json, '$.status', 'Suspended') WHERE user_source_id = (SELECT id FROM auth_user WHERE email = ?)",
      )
      .run("casey@example.com");
    app.sqlite
      .prepare(
        "UPDATE users SET raw_json = json_set(raw_json, '$.status', 'Suspended') WHERE email = ?",
      )
      .run("casey@example.com");
    expect((await mcp(app, contractor.tokens.access_token, toolsList)).status).not.toBe(200);
  });

  it("personal access tokens can't approve apps or manage connected apps", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const pat = (await app.request("POST", "/api/auth/tokens", { name: "PAT" })).json.token;
    const auth = { Authorization: `Bearer ${pat}`, Cookie: "" };
    expect((await app.request("GET", "/api/auth/connected-apps", undefined, auth)).status).toBe(
      403,
    );
    const az = await app.request(
      "GET",
      `/api/auth/oauth2/authorize?${authorizeQuery({ clientId })}`,
      undefined,
      auth,
    );
    // Not signed in as far as Better Auth is concerned: sent to sign in, no code.
    expect(new URL(az.headers.get("location") ?? "/", ORIGIN).searchParams.get("code")).toBeNull();
  });
});

describe("Dynamic Client Registration", () => {
  it("registers public clients with safe redirect URIs only", async () => {
    const app = await setupOwner();
    for (const redirect_uris of [
      [],
      ["javascript:alert(1)"],
      ["http://evil.example.org/callback"],
      ["https://claude.ai/cb#frag"],
    ]) {
      const res = await register(app, { client_name: "Bad", redirect_uris });
      expect(res.status, JSON.stringify(redirect_uris)).toBeGreaterThanOrEqual(400);
    }
    const ok = await register(app, {
      client_name: "Claude Code",
      redirect_uris: ["http://localhost/callback"],
      token_endpoint_auth_method: "none",
    });
    expect(ok.status).toBe(201);
    expect(ok.json.client_secret).toBeUndefined();
  });

  it("rate limits registrations per address", async () => {
    const app = await setupOwner();
    const ip = "203.0.113.77";
    const body = { client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK] };
    let limited = 0;
    for (let i = 0; i < 12; i++) {
      const res = await register(app, body, ip);
      if (res.status === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
    expect((await register(app, body, "203.0.113.78")).status).toBe(201);
  });
});

describe("Client ID Metadata Documents", () => {
  const claudeDoc = {
    client_id: CIMD_URL,
    client_name: "Claude",
    client_uri: "https://claude.example.net",
    redirect_uris: [CLAUDE_CALLBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  const jsonDoc = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "max-age=3600" },
    });

  it("fetches the document and completes the flow", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => jsonDoc(claudeDoc));
    const app = await setupOwner({ fetch });
    const { tokens } = await connect(app, CIMD_URL);
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(200);
    expect(fetch).toHaveBeenCalled();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(CIMD_URL);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeDefined();
  });

  it("never fetches client_id URLs that could reach internal hosts", async () => {
    const fetch = vi.fn(async () => jsonDoc(claudeDoc));
    const app = await setupOwner({ fetch });
    for (const clientId of [
      "http://claude.example.net/oauth/meta",
      "https://127.0.0.1/meta",
      "https://10.0.0.5/meta",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/meta",
      "https://localhost/meta",
      "https://metadata.internal/meta",
      "https://printer.local/meta",
      "https://intranet/meta",
      "https://user:pass@claude.example.net/meta",
      "https://claude.example.net/meta#frag",
      `${ORIGIN}/api/auth/oauth2/register`,
    ]) {
      const az = await authorize(app, { clientId });
      expect(az.location?.pathname ?? "", clientId).not.toBe("/oauth/consent");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects bad documents: redirects, mismatched client_id, too large, timeouts", async () => {
    const cases: Array<[string, () => Response | Promise<Response>]> = [
      [
        "redirect",
        () => new Response(null, { status: 302, headers: { Location: "https://10.0.0.1/" } }),
      ],
      ["mismatch", () => jsonDoc({ ...claudeDoc, client_id: "https://evil.example.org/meta" })],
      ["huge", () => jsonDoc({ ...claudeDoc, padding: "x".repeat(20_000) })],
      ["unsafe redirect", () => jsonDoc({ ...claudeDoc, redirect_uris: ["javascript:alert(1)"] })],
      [
        "timeout",
        () => Promise.reject(new DOMException("The operation timed out", "TimeoutError")),
      ],
    ];
    for (const [label, respond] of cases) {
      const app = await setupOwner({ fetch: vi.fn(async () => respond()) });
      const az = await authorize(app, { clientId: CIMD_URL });
      expect(az.location?.pathname ?? "", label).not.toBe("/oauth/consent");
      app.close();
      t = undefined;
    }
  });
});
