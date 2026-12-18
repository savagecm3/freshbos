// Optional helper for the advanced/offline command-line FreshBooks import.
// Most people should use Settings → Import from FreshBooks in the app instead,
// which runs the OAuth flow itself (docs/importing-from-freshbooks.md).
//
// Reads FRESHBOOKS_CLIENT_ID, FRESHBOOKS_CLIENT_SECRET and FRESHBOOKS_REDIRECT_URI
// from the environment (or .env), and stores the OAuth token at
// FRESHBOOKS_TOKEN_PATH (default: ./data/freshbooks-token.json, inside the
// git-ignored data directory, written with mode 0600).
//
//   pnpm run freshbooks:auth-url            # print the URL to approve access
//   pnpm run freshbooks:token --code=CODE   # exchange the returned code
//   pnpm run freshbooks:token               # refresh the saved token
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config as loadDotEnv } from "dotenv";

loadDotEnv({ quiet: true });

const tokenPath = path.resolve(
  process.cwd(),
  process.env.FRESHBOOKS_TOKEN_PATH || "./data/freshbooks-token.json",
);

const DEFAULT_SCOPES = [
  "user:profile:read",
  "user:account:read",
  "user:clients:read",
  "user:invoices:read",
  "user:estimates:read",
  "user:payments:read",
  "user:expenses:read",
  "user:billable_items:read",
  "user:taxes:read",
  "user:projects:read",
  "user:time_entries:read",
  "user:bills:read",
  "user:bill_payments:read",
  "user:bill_vendors:read",
  "user:credit_notes:read",
  "user:reports:read",
  "user:journal_entries:read",
  "user:other_income:read",
  "user:retainers:read",
];

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(
      `Missing ${name}. Create a FreshBooks developer app (https://my.freshbooks.com/#/developer), ` +
        "then set FRESHBOOKS_CLIENT_ID, FRESHBOOKS_CLIENT_SECRET and FRESHBOOKS_REDIRECT_URI in .env.",
    );
    process.exit(1);
  }
  return value;
}

function readArg(name) {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function getAuthorizeUrl() {
  const url = new URL("https://auth.freshbooks.com/oauth/authorize");
  url.searchParams.set("client_id", requireEnv("FRESHBOOKS_CLIENT_ID"));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", requireEnv("FRESHBOOKS_REDIRECT_URI"));
  url.searchParams.set("scope", readArg("scope") ?? DEFAULT_SCOPES.join(" "));
  return url.toString().replaceAll("+", "%20");
}

async function readSavedRefreshToken() {
  try {
    const saved = JSON.parse(await readFile(tokenPath, "utf-8"));
    return saved.refresh_token;
  } catch {
    return undefined;
  }
}

async function requestToken() {
  const clientId = requireEnv("FRESHBOOKS_CLIENT_ID");
  const clientSecret = requireEnv("FRESHBOOKS_CLIENT_SECRET");
  const redirectUri = requireEnv("FRESHBOOKS_REDIRECT_URI");
  const code = readArg("code");
  const refreshToken = code ? undefined : (readArg("refresh") ?? (await readSavedRefreshToken()));

  if (!code && !refreshToken) {
    console.error(
      "Pass --code=... (from the approved authorization URL) or --refresh=... to get a token.",
    );
    process.exit(1);
  }

  const body = refreshToken
    ? {
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        redirect_uri: redirectUri,
      }
    : {
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      };

  const response = await fetch("https://api.freshbooks.com/auth/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`Token request failed: ${response.status} ${response.statusText}\n${text}`);
  }

  return JSON.parse(text);
}

if (process.argv.includes("--auth-url")) {
  console.log(getAuthorizeUrl());
} else {
  const token = await requestToken();
  await mkdir(path.dirname(tokenPath), { recursive: true });
  await writeFile(tokenPath, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
  console.log(`Saved token to ${tokenPath}`);
  console.log(`Scope: ${token.scope}`);
  console.log(`Expires in: ${token.expires_in} seconds`);
}
