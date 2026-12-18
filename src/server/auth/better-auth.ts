/**
 * Better Auth inside the database Durable Object: staff identity, password sign-in, sessions,
 * two-factor authentication (TOTP and backup codes), and the OAuth 2.1 provider that lets MCP
 * clients such as Claude connect to /api/mcp with sign-in (`@better-auth/mcp`, with Client ID
 * Metadata Documents from `@better-auth/cimd` and Dynamic Client Registration).
 *
 * One instance per public origin (the MCP resource and issuer are that origin's URLs), built lazily
 * in the Durable Object on the existing Drizzle client (src/server/auth/handler.ts), so Better Auth
 * reads and writes the same SQLite database as every op. No new binding. Tables: migration 17.
 *
 * Better Auth only says who someone is. What they may do stays with Freshbos: `executeOp` and
 * `checkApiEndpointPermission` apply the member's role, module permissions and own-records scoping.
 */
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, twoFactor } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { DatabaseClient } from "../../db/d1-adapter";
import * as schema from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { hashPassword } from "../security/passwords";
import { touchLastLogin } from "../services/auth-service";
import { SESSION_COOKIE_NAME, SESSION_TTL_MS, verifyStoredPassword } from "../services/auth-store";
import type { SqlLike } from "../services/auth-store";

/** Better Auth model name → our Drizzle table (src/db/schema.ts, migration 17). */
export const betterAuthSchema = {
  user: schema.baUser,
  session: schema.baSession,
  account: schema.baAccount,
  verification: schema.baVerification,
  jwks: schema.baJwks,
  twoFactor: schema.baTwoFactor,
  oauthClient: schema.baOauthClient,
  oauthResource: schema.baOauthResource,
  oauthClientResource: schema.baOauthClientResource,
  oauthRefreshToken: schema.baOauthRefreshToken,
  oauthAccessToken: schema.baOauthAccessToken,
  oauthConsent: schema.baOauthConsent,
  oauthClientAssertion: schema.baOauthClientAssertion,
};

/** MCP scopes: read tools, and tools that create or change records. */
export const MCP_READ_SCOPE = "mcp:read";
export const MCP_WRITE_SCOPE = "mcp:write";
export const MCP_SCOPES = [MCP_READ_SCOPE, MCP_WRITE_SCOPE];

/** Where Better Auth sends the browser to sign in and to approve an app (one page does both). */
export const CONSENT_PAGE = "/oauth/consent";

export const CIMD_TIMEOUT_MS = 5000;
export const CIMD_MAX_BYTES = 16 * 1024;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export type AuthDeps = {
  db: DatabaseClient;
  sqlite: SqlLike;
  /** Public origin, e.g. https://books.example.com. */
  origin: string;
  secret: string;
  fetch?: Fetcher;
};

/** Names that only resolve inside a network (the `cimd` plugin already refuses IP literals). */
function isInternalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    !host.includes(".") ||
    host === "localhost" ||
    /\.(localhost|local|internal|intranet|lan|home\.arpa|arpa)$/.test(host)
  );
}

/**
 * Fetches a Client ID Metadata Document for the `cimd` plugin, which has already validated the URL
 * (https, public host, no IP literal). Workers can't resolve DNS or pin connections, so this adds
 * what it can: no local or internal names, no redirects, 5 seconds and 16 KB. Cloudflare's network
 * doesn't route a Worker's fetch to private address space.
 */
export function guardedMetadataFetch(fetcher: Fetcher, ownOrigin: string): Fetcher {
  return async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== "https:" || isInternalHostname(url.hostname) || url.origin === ownOrigin)
      throw new Error("Client metadata URL is not allowed");
    const response = await fetcher(url.toString(), {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
    });
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > CIMD_MAX_BYTES) throw new Error("Client metadata is too large");
    if (!response.body) return response;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > CIMD_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("Client metadata is too large");
      }
      chunks.push(value);
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

export function createFreshbosAuth(deps: AuthDeps) {
  const fetcher: Fetcher = deps.fetch ?? ((input, init) => fetch(input, init));
  const secure = deps.origin.startsWith("https://");
  return betterAuth({
    appName: APP_NAME,
    baseURL: deps.origin,
    basePath: "/api/auth",
    secret: deps.secret,
    database: drizzleAdapter(deps.db, { provider: "sqlite", schema: betterAuthSchema }),
    telemetry: { enabled: false },
    // The JWT plugin's own token route isn't used: MCP clients get tokens from /oauth2/token.
    disabledPaths: ["/token"],
    session: {
      expiresIn: Math.floor(SESSION_TTL_MS / 1000),
      updateAge: Math.floor(SESSION_TTL_MS / 2000),
    },
    advanced: {
      // The session cookie keeps its old name, so scripts and the portal's cookie rules still apply.
      useSecureCookies: false,
      cookiePrefix: "freshbos",
      defaultCookieAttributes: { secure },
      cookies: { session_token: { name: SESSION_COOKIE_NAME } },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    // Per Durable Object (one per deployment), so in memory is shared by every request.
    rateLimit: {
      enabled: true,
      storage: "memory",
      window: 60,
      max: 120,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/two-factor/verify-totp": { window: 300, max: 10 },
        "/two-factor/verify-backup-code": { window: 300, max: 10 },
        "/two-factor/enable": { window: 300, max: 10 },
        "/oauth2/register": { window: 3600, max: 10 },
        "/oauth2/token": { window: 60, max: 60 },
      },
    },
    databaseHooks: {
      session: {
        create: {
          // A two-factor sign-in finishes in Better Auth's own endpoint; record it the same way.
          after: async (session) => touchLastLogin(deps.db as never, session.userId),
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      // Team members are created by first-run setup and invites, never by self sign-up.
      disableSignUp: true,
      password: {
        hash: async (password) => hashPassword(password),
        verify: async ({ hash, password }) => verifyStoredPassword(deps.sqlite, hash, password),
      },
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: CONSENT_PAGE,
        consentPage: CONSENT_PAGE,
        resource: `${deps.origin}/api/mcp`,
        scopes: ["openid", "profile", "email", "offline_access", ...MCP_SCOPES],
        // Claude registers itself (DCR) when it can't use its metadata document.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: [...MCP_SCOPES, "offline_access"],
        clientRegistrationDefaultApplicationType: "infer",
      }),
      cimd({
        fetchClientMetadataResource: guardedMetadataFetch(fetcher, deps.origin) as never,
        metadataProfile: "mcp-2026-07-28",
      }),
      twoFactor({ issuer: APP_NAME }),
    ],
  });
}

export type FreshbosAuth = ReturnType<typeof createFreshbosAuth>;
