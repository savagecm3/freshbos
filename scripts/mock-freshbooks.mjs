#!/usr/bin/env node
/**
 * A tiny fake FreshBooks API for trying the in-app import end to end on your machine, without a
 * FreshBooks account. All data is fictional.
 *
 *   node scripts/mock-freshbooks.mjs [port]          # default port 5390
 *
 * Then run the app in development with the import pointed at it (honoured ONLY when
 * ENVIRONMENT=development; production always talks to FreshBooks):
 *
 *   # .dev.vars
 *   ENVIRONMENT=development
 *   FRESHBOOKS_API_BASE_URL=http://localhost:5390
 *
 * In Settings → Import from FreshBooks, use Client ID `mock-client-id` and Client Secret
 * `mock-client-secret`. "Connect FreshBooks" opens this server's authorize page; "Authorize"
 * sends you back to the app's callback like FreshBooks does.
 *
 * What it serves:
 *   GET  /oauth/authorize                      consent page (Authorize / Deny)
 *   POST /auth/oauth/token                     authorization_code and refresh_token grants
 *   GET  /auth/api/v1/users/me                 one user, two businesses
 *   GET  /accounting/account/<id>/...          clients (3 pages), invoices (2 pages, one 429 with
 *                                              Retry-After first), payments, expenses with a receipt
 *   GET  /service/uploads/attachments/<jwt>    the receipt (a small PDF)
 *   everything else                            an empty list
 */
import { createServer } from "node:http";

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 5390);
const CLIENT_ID = "mock-client-id";
const CLIENT_SECRET = "mock-client-secret";
const ACCOUNT_ID = "MockAcct1";
const BUSINESS_ID = 9001;
const PER_PAGE = 2; // small, so the import has to page

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const PDF = Buffer.from("%PDF-1.4\n% mock receipt\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const RECEIPT_JWT = `h.${b64({ original_filename: "receipt.pdf", media_type: "application/pdf", length: PDF.byteLength })}.s`;

const codes = new Set();
const accessTokens = new Set();
const refreshTokens = new Set();
let rateLimited = false;

const clients = [
  {
    id: 6101,
    organization: "Globex Corp",
    fname: "Sam",
    lname: "Example",
    email: "ap@example.com",
    currency_code: "USD",
  },
  {
    id: 6102,
    organization: "Initech LLC",
    fname: "Alex",
    lname: "Sample",
    email: "billing@example.org",
    currency_code: "USD",
  },
  {
    id: 6103,
    organization: "Umbrella Ltd",
    fname: "Robin",
    lname: "Test",
    email: "accounts@example.com",
    currency_code: "USD",
  },
  {
    id: 6104,
    organization: "Vandelay Imports",
    fname: "Casey",
    lname: "Placeholder",
    email: "finance@example.com",
    currency_code: "USD",
  },
  {
    id: 6105,
    organization: "Hooli Inc.",
    fname: "Jordan",
    lname: "Demo",
    email: "payables@example.org",
    currency_code: "USD",
  },
];

const money = (amount) => ({ amount, code: "USD" });
const line = (name, amount) => ({
  name,
  description: "",
  qty: "1",
  unit_cost: money(amount),
  amount: money(amount),
});
const invoices = [
  {
    invoiceid: 73001,
    invoice_number: "MOCK-0001",
    customerid: 6101,
    create_date: "2026-01-05",
    due_date: "2026-02-04",
    amount: money("1200.00"),
    outstanding: money("0.00"),
    paid: money("1200.00"),
    v3_status: "paid",
    currency_code: "USD",
    lines: [line("Consulting", "1200.00")],
  },
  {
    invoiceid: 73002,
    invoice_number: "MOCK-0002",
    customerid: 6102,
    create_date: "2026-01-12",
    due_date: "2026-02-11",
    amount: money("450.00"),
    outstanding: money("450.00"),
    paid: money("0.00"),
    v3_status: "sent",
    currency_code: "USD",
    lines: [line("Design work", "450.00")],
  },
  {
    invoiceid: 73003,
    invoice_number: "MOCK-0003",
    customerid: 6103,
    create_date: "2026-02-01",
    due_date: "2026-03-03",
    amount: money("980.00"),
    outstanding: money("980.00"),
    paid: money("0.00"),
    v3_status: "draft",
    currency_code: "USD",
    lines: [line("Support plan", "980.00")],
  },
];
const payments = [
  {
    logid: 81001,
    invoiceid: 73001,
    clientid: 6101,
    amount: money("1200.00"),
    date: "2026-01-20",
    type: "Check",
  },
];
const expenses = [
  {
    expenseid: 91001,
    vendor: "Paper Supply Co",
    amount: money("42.50"),
    date: "2026-01-08",
    notes: "Printer paper",
    attachment: { id: 990, media_type: "application/pdf", jwt: RECEIPT_JWT },
  },
];

const usersMe = {
  response: {
    id: 4242,
    identity_id: 4242,
    first_name: "Jane",
    last_name: "Doe",
    email: "jane@example.com",
    business_memberships: [
      {
        role: "owner",
        business: {
          id: BUSINESS_ID,
          name: "Acme GmbH",
          account_id: ACCOUNT_ID,
          business_uuid: "mock-uuid-9001",
          base_currency_code: "USD",
        },
      },
      {
        role: "owner",
        business: {
          id: 9002,
          name: "Globex Holdings",
          account_id: "MockAcct2",
          business_uuid: "mock-uuid-9002",
          base_currency_code: "EUR",
        },
      },
    ],
  },
};

function send(res, status, body, headers = {}) {
  const isBuffer = Buffer.isBuffer(body);
  const payload = isBuffer || typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": isBuffer
      ? "application/pdf"
      : typeof body === "string"
        ? "text/html; charset=utf-8"
        : "application/json",
    ...headers,
  });
  res.end(payload);
}

function list(res, key, items, page) {
  const pages = Math.max(1, Math.ceil(items.length / PER_PAGE));
  const slice = items.slice((page - 1) * PER_PAGE, page * PER_PAGE);
  send(res, 200, {
    response: { result: { [key]: slice, page, pages, per_page: PER_PAGE, total: items.length } },
  });
}

function issueTokens() {
  const access = `mock-access-${crypto.randomUUID()}`;
  const refresh = `mock-refresh-${crypto.randomUUID()}`;
  accessTokens.add(access);
  refreshTokens.add(refresh);
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: "Bearer",
    expires_in: 43200,
    scope: "user:profile:read",
    created_at: Math.floor(Date.now() / 1000),
  };
}

const escape = (s) => String(s).replaceAll(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf-8");
  if (!text) return {};
  if ((req.headers["content-type"] ?? "").includes("application/json")) return JSON.parse(text);
  return Object.fromEntries(new URLSearchParams(text));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  console.log(`${req.method} ${url.pathname}${url.search ? "?…" : ""}`);
  try {
    if (url.pathname === "/oauth/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      if (url.searchParams.get("client_id") !== CLIENT_ID || !/^https?:\/\//.test(redirectUri)) {
        return send(
          res,
          400,
          "<h1>Mock FreshBooks</h1><p>Unknown client_id or bad redirect_uri.</p>",
        );
      }
      const code = `mock-code-${crypto.randomUUID()}`;
      codes.add(code);
      const allow = new URL(redirectUri);
      allow.searchParams.set("code", code);
      allow.searchParams.set("state", state);
      const deny = new URL(redirectUri);
      deny.searchParams.set("error", "access_denied");
      deny.searchParams.set("state", state);
      return send(
        res,
        200,
        `<!doctype html><title>Mock FreshBooks</title><h1>Mock FreshBooks</h1>
<p>Let <b>${escape(CLIENT_ID)}</b> read your FreshBooks data?</p>
<p><a id="authorize" href="${escape(allow)}">Authorize</a> · <a id="deny" href="${escape(deny)}">Deny</a></p>`,
      );
    }

    if (url.pathname === "/auth/oauth/token" && req.method === "POST") {
      const body = await readBody(req);
      if (body.client_id !== CLIENT_ID || body.client_secret !== CLIENT_SECRET)
        return send(res, 401, { error: "invalid_client", error_description: "Unknown client." });
      if (body.grant_type === "authorization_code" && codes.delete(body.code))
        return send(res, 200, issueTokens());
      if (body.grant_type === "refresh_token" && refreshTokens.delete(body.refresh_token))
        return send(res, 200, issueTokens());
      return send(res, 400, {
        error: "invalid_grant",
        error_description: "The code or refresh token is not valid.",
      });
    }

    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!accessTokens.has(token)) return send(res, 401, { error: "unauthenticated" });

    if (url.pathname === "/auth/api/v1/users/me") return send(res, 200, usersMe);
    if (url.pathname === `/service/uploads/attachments/${RECEIPT_JWT}`) return send(res, 200, PDF);
    if (url.pathname.startsWith("/service/uploads/")) return send(res, 404, { error: "not found" });

    const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
    const accounting = `/accounting/account/${ACCOUNT_ID}`;
    if (url.pathname === `${accounting}/users/clients`) return list(res, "clients", clients, page);
    if (url.pathname === `${accounting}/invoices/invoices`) {
      // One rate limit on the second page, to show the job waiting and resuming.
      if (page === 2 && !rateLimited) {
        rateLimited = true;
        return send(res, 429, { error: "Too Many Requests" }, { "Retry-After": "2" });
      }
      return list(res, "invoices", invoices, page);
    }
    if (url.pathname === `${accounting}/payments/payments`)
      return list(res, "payments", payments, page);
    if (url.pathname === `${accounting}/expenses/expenses`)
      return list(res, "expenses", expenses, page);
    if (url.pathname.includes("/payment_options")) return send(res, 404, { error: "not found" });
    // Every other resource: an empty list.
    return send(res, 200, {
      response: { result: { page: 1, pages: 1, per_page: PER_PAGE, total: 0 } },
    });
  } catch (error) {
    console.error(error);
    return send(res, 500, { error: "mock error" });
  }
});

server.listen(PORT, () =>
  console.log(
    `Mock FreshBooks API on http://localhost:${PORT} (client id ${CLIENT_ID}, secret ${CLIENT_SECRET})`,
  ),
);
