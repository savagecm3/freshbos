#!/usr/bin/env node
/**
 * End-to-end smoke test against a running Freshbos (`pnpm run dev`, `pnpm run preview`, or a deploy
 * you are willing to set up). It needs an EMPTY database: it runs first-run setup.
 *
 *   pnpm run smoke http://localhost:5173
 *   SMOKE_BASE_URL=http://localhost:4173 pnpm run smoke
 *
 * Exits non-zero on the first failed check.
 */
const base = (process.argv[2] ?? process.env.SMOKE_BASE_URL ?? "http://localhost:5173").replace(
  /\/$/,
  "",
);
const origin = new URL(base).origin;
let cookie = "";
let passed = 0;

function fail(message, detail) {
  console.error(`\n✗ ${message}`);
  if (detail !== undefined)
    console.error(typeof detail === "string" ? detail.slice(0, 2000) : detail);
  process.exit(1);
}

function ok(message) {
  passed += 1;
  console.log(`✓ ${message}`);
}

async function request(method, path, { body, auth = true, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      // Browsers send Origin on POST/PUT; the API's CSRF check requires it to match.
      ...(method !== "GET" ? { Origin: origin } : {}),
      ...(auth && cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  for (const c of setCookie) {
    const pair = c.split(";")[0];
    if (pair.startsWith("freshbos_session=")) cookie = pair.endsWith("=") ? "" : pair;
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function expectStatus(method, path, status, opts) {
  const res = await request(method, path, opts);
  const expected = Array.isArray(status) ? status : [status];
  if (!expected.includes(res.status))
    fail(`${method} ${path} → expected ${expected.join(" or ")}, got ${res.status}`, res.text);
  return res;
}

const password = `smoke-${crypto.randomUUID()}`;
const setupBody = {
  business: {
    name: "Acme Inc.",
    country: "US",
    currency: "USD",
    timezone: "UTC",
    locale: "en-US",
    email: "owner@example.com",
  },
  owner: { firstName: "Jane", lastName: "Doe", email: "owner@example.com", password },
};

console.log(`Smoke testing ${base}\n`);

// Health and first-run state
{
  const res = await expectStatus("GET", "/api/health", 200);
  if (res.json?.ok !== true) fail("/api/health is not ok", res.text);
  ok("GET /api/health");
}
{
  const res = await expectStatus("GET", "/api/setup/status", 200);
  if (res.json?.needsSetup !== true)
    fail("setup status should report needsSetup:true on an empty database", res.text);
  ok("setup status is needsSetup:true");
}
{
  const res = await expectStatus("GET", "/api/clients", 401, { auth: false });
  if (res.json?.error !== "unauthorized")
    fail("unauthenticated API call should return { error: 'unauthorized' }", res.text);
  await expectStatus("GET", "/api/business-profile", 401, { auth: false });
  await expectStatus("GET", "/api/resources/invoices", 401, { auth: false });
  ok("unauthenticated API calls return 401");
}
{
  const res = await request("POST", "/api/setup", {
    body: setupBody,
    headers: { Origin: "https://evil.example" },
  });
  if (res.status !== 403)
    fail(`cross-origin POST /api/setup should be blocked (403), got ${res.status}`, res.text);
  ok("cross-origin POST is blocked (CSRF)");
}

// Setup
{
  const res = await expectStatus("POST", "/api/setup", 200, { body: setupBody });
  if (res.json?.ok !== true || res.json?.authenticated !== true)
    fail("setup did not sign the owner in", res.text);
  if (!cookie) fail("setup did not set the session cookie");
  if (JSON.stringify(res.json).includes(password)) fail("setup response echoes the password");
  ok("POST /api/setup creates the owner and signs in");
}
{
  await expectStatus("POST", "/api/setup", 409, { body: setupBody });
  const status = await expectStatus("GET", "/api/setup/status", 200);
  if (status.json?.needsSetup !== false)
    fail("setup status should be needsSetup:false after setup", status.text);
  ok("second setup returns 409");
}
{
  const res = await expectStatus("GET", "/api/auth/session", 200);
  if (res.json?.authenticated !== true || res.json?.user?.email !== "owner@example.com")
    fail("session is not authenticated", res.text);
  if (/password|hash/i.test(JSON.stringify(res.json?.user ?? {})))
    fail("session user leaks credentials", res.text);
  ok("GET /api/auth/session is authenticated");
}
{
  const res = await expectStatus("GET", "/api/business-profile", 200);
  if (res.json?.name !== "Acme Inc." || res.json?.currency !== "USD")
    fail("business profile does not match setup", res.text);
  ok("GET /api/business-profile");
}

// Lists, reports, dashboard
for (const resource of [
  "clients",
  "invoices",
  "estimates",
  "payments",
  "expenses",
  "projects",
  "timeEntries",
  "items",
  "taxes",
]) {
  const res = await expectStatus("GET", `/api/resources/${resource}`, 200);
  if (!Array.isArray(res.json?.data))
    fail(`/api/resources/${resource} did not return a data array`, res.text);
}
ok("every list endpoint returns 200");
{
  const res = await expectStatus("GET", "/api/resources/expenseCategories", 200);
  if (!Array.isArray(res.json?.data) || res.json.data.length === 0)
    fail("setup should seed the default expense categories", res.text);
  ok("setup seeds the default expense categories");
}
await expectStatus("GET", "/api/expenses", 200);
for (const report of ["profit-loss", "accounts-aging"])
  await expectStatus("GET", `/api/reports/${report}`, 200);
ok("profit-loss and accounts-aging reports return 200");
await expectStatus("GET", "/api/dashboard", 200);
ok("dashboard returns 200");

// Create a client
{
  const res = await expectStatus("POST", "/api/resources/clients", [200, 201], {
    body: {
      organization: "Example Client Co.",
      firstName: "Sam",
      lastName: "Lee",
      email: "sam@example.com",
    },
  });
  const id = res.json?.data?.sourceId;
  if (!id) fail("creating a client returned no sourceId", res.text);
  const list = await expectStatus("GET", "/api/resources/clients", 200);
  if (!list.json.data.some((c) => c.sourceId === id))
    fail("new client is not in the list", list.text);
  ok("creating a client works");
}

// Settings never return secrets
{
  const secret = `smtp-secret-${crypto.randomUUID()}`;
  await expectStatus("PUT", "/api/settings/emails", 200, {
    body: { smtpHost: "smtp.example.com", smtpUser: "mailer", smtpPass: secret },
  });
  const all = await expectStatus("GET", "/api/settings", 200);
  const one = await expectStatus("GET", "/api/settings/emails", 200);
  if (all.text.includes(secret) || one.text.includes(secret))
    fail("/api/settings returns a secret value");
  if (!/"smtpPassSet":true/.test(all.text))
    fail("/api/settings should report smtpPassSet:true", all.text);
  ok("/api/settings contains no secret values");
}

// Import from FreshBooks: status on an empty install, and a state that was never issued is refused
{
  const status = await expectStatus("GET", "/api/import/freshbooks", 200);
  if (!status.json?.redirectUri?.endsWith("/api/import/freshbooks/callback"))
    fail("import status should show the redirect URI", status.text);
  if (status.json.connection !== null || status.json.job !== null)
    fail("a fresh install should have no FreshBooks connection or import job", status.text);
  const callback = await expectStatus(
    "GET",
    "/api/import/freshbooks/callback?code=x&state=never-issued",
    303,
  );
  if (!callback.headers.get("location")?.startsWith("/settings/import?error="))
    fail("an unknown OAuth state should be refused", callback.headers.get("location"));
  await expectStatus("POST", "/api/import/freshbooks/start", 409, { body: {} });
  ok("FreshBooks import status, state check and start guard");
}

// Unknown API paths are JSON 404s, not the HTML app
{
  const res = await expectStatus("GET", "/api/does-not-exist", 404);
  if (!res.json) fail("unknown /api path should return JSON", res.text);
  ok("unknown /api path returns JSON 404");
}

// The web app
for (const path of ["/", "/invoices", "/view/invoice/not-a-real-token"]) {
  const res = await expectStatus("GET", path, 200, { auth: false });
  if (!(res.headers.get("content-type") ?? "").includes("text/html") || !/<html/i.test(res.text))
    fail(`GET ${path} is not HTML`, res.text);
  if (!/frame-ancestors 'self'/.test(res.headers.get("content-security-policy") ?? ""))
    fail(`GET ${path} can be framed by other sites`);
}
ok("GET / and SPA deep links return 200 HTML that other sites can't frame");

// Sign out
{
  await expectStatus("POST", "/api/auth/logout", 200);
  cookie = "";
  await expectStatus("GET", "/api/resources/clients", 401, { auth: false });
  ok("logout ends the session");
}

console.log(`\nAll ${passed} smoke checks passed.`);
