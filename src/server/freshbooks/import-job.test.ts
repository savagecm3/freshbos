/**
 * The in-app FreshBooks import end to end, against a fake FreshBooks API (mocked fetch) and an
 * in-memory database: connect (OAuth), discover businesses, run the job through Durable Object
 * alarm steps, and re-run it. All data is fictional.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { checkApiEndpointPermission, resolveMemberPermissions } from "../services/auth-service";
import { consumeOAuthState, createOAuthState, OAUTH_STATE_TTL_MS } from "./store";
import { MAX_ATTEMPTS, runImportStep } from "./import-job";
import type { ImportJobView } from "./import-job";

const CLIENT_ID = "fb-client-id-123";
const CLIENT_SECRET = "fb-client-secret-SHOULD-NEVER-LEAK";
const ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
const PDF = new TextEncoder().encode("%PDF-1.4\n% fake receipt\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const RECEIPT_JWT = `h.${b64({ original_filename: "receipt.pdf", media_type: "application/pdf", length: PDF.byteLength })}.s`;
const LOGO_JWT = `h.${b64({ original_filename: "logo.png", media_type: "image/png" })}.s`;

type Call = { method: string; url: URL; auth: string | null; body: Record<string, unknown> | null };

/** A small fake of the FreshBooks API. Tokens: ACCESS-TOKEN-ONE expires after the clients are listed; REFRESH-TOKEN-ONE refreshes to ACCESS-TOKEN-TWO. */
function fakeFreshBooks() {
  const calls: Call[] = [];
  const state = {
    validTokens: new Set(["ACCESS-TOKEN-ONE"]),
    rateLimitOnce: new Set(["clients:2"]),
    expireAt1On: "invoices",
    issued: 0,
    clients: [
      { id: 4101, organization: "Globex Corp", email: "ap@example.com" },
      { id: 4102, organization: "Initech LLC", email: "billing@example.org" },
      { id: 4103, organization: "Umbrella Ltd", email: "accounts@example.com" },
    ],
  };
  const list = (key: string, items: unknown[], page = 1, pages = 1) =>
    Response.json({
      response: { result: { [key]: items, page, pages, per_page: 100, total: items.length } },
    });

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method: init?.method ?? "GET", url, auth: headers.get("authorization"), body });

    if (url.pathname === "/auth/oauth/token") {
      if (body?.client_secret !== CLIENT_SECRET)
        return Response.json({ error: "invalid_client" }, { status: 401 });
      if (body.grant_type === "authorization_code" && body.code === "good-code") {
        state.issued += 1;
        return Response.json({
          access_token: "ACCESS-TOKEN-ONE",
          refresh_token: "REFRESH-TOKEN-ONE",
          expires_in: 43200,
          scope: "user:profile:read",
        });
      }
      if (body.grant_type === "refresh_token" && body.refresh_token === "REFRESH-TOKEN-ONE") {
        state.validTokens.add("ACCESS-TOKEN-TWO");
        return Response.json({
          access_token: "ACCESS-TOKEN-TWO",
          refresh_token: "REFRESH-TOKEN-TWO",
          expires_in: 43200,
        });
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const token = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    // The first access token "expires" when the job reaches invoices.
    if (url.pathname.endsWith(`/${state.expireAt1On}/${state.expireAt1On}`))
      state.validTokens.delete("ACCESS-TOKEN-ONE");
    if (!state.validTokens.has(token)) return new Response("unauthorized", { status: 401 });

    if (url.hostname === "my.freshbooks.com") {
      if (url.pathname.endsWith(RECEIPT_JWT))
        return new Response(PDF, { headers: { "Content-Type": "application/pdf" } });
      if (url.pathname.endsWith(LOGO_JWT))
        return new Response(PNG, { headers: { "Content-Type": "image/png" } });
      return new Response("not found", { status: 404 });
    }

    if (url.pathname === "/auth/api/v1/users/me") {
      return Response.json({
        response: {
          id: 501,
          first_name: "Jane",
          last_name: "Doe",
          email: "jane@example.com",
          business_memberships: [
            {
              role: "owner",
              business: {
                id: 77,
                name: "Acme GmbH",
                account_id: "AbC1",
                business_uuid: "uuid-77",
                base_currency_code: "EUR",
              },
            },
            {
              role: "owner",
              business: {
                id: 78,
                name: "Globex Holdings",
                account_id: "XyZ2",
                business_uuid: "uuid-78",
              },
            },
          ],
        },
      });
    }

    const page = Number(url.searchParams.get("page") ?? 1);
    if (url.pathname === "/accounting/account/AbC1/users/clients") {
      const key = `clients:${page}`;
      if (state.rateLimitOnce.delete(key))
        return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "7" } });
      return list(
        "clients",
        page === 1 ? state.clients.slice(0, 2) : state.clients.slice(2),
        page,
        2,
      );
    }
    if (url.pathname === "/accounting/account/AbC1/invoices/invoices") {
      return list("invoices", [
        {
          invoiceid: 52001,
          invoice_number: "0001",
          customerid: 4101,
          create_date: "2026-01-02",
          amount: { amount: "120.00", code: "EUR" },
          outstanding: { amount: "0.00", code: "EUR" },
          v3_status: "paid",
          lines: [],
          presentation: { image_logo_src: `/service/uploads/images/${LOGO_JWT}` },
        },
        {
          invoiceid: 52002,
          invoice_number: "0002",
          customerid: 4102,
          create_date: "2026-01-05",
          amount: { amount: "80.00", code: "EUR" },
          outstanding: { amount: "80.00", code: "EUR" },
          v3_status: "sent",
          lines: [],
        },
      ]);
    }
    if (url.pathname === "/accounting/account/AbC1/payments/payments") {
      return list("payments", [
        {
          logid: 9301,
          invoiceid: 52001,
          clientid: 4101,
          amount: { amount: "120.00", code: "EUR" },
          date: "2026-01-10",
          type: "Check",
        },
      ]);
    }
    if (url.pathname === "/accounting/account/AbC1/expenses/expenses") {
      return list("expenses", [
        {
          expenseid: 7731,
          vendor: "Paper Supply Co",
          amount: { amount: "42.50", code: "EUR" },
          date: "2026-01-08",
          attachment: { id: 900, media_type: "application/pdf", jwt: RECEIPT_JWT },
        },
      ]);
    }
    if (url.pathname.includes("/payment_options"))
      return new Response("not found", { status: 404 });
    if (url.pathname.includes("/reports/"))
      return Response.json({ response: { result: { report: { rows: [] } } } });
    // Everything else: an empty list.
    return Response.json({ response: { result: { page: 1, pages: 1, total: 0 } } });
  };

  return { fetch, calls, state };
}

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupApp(options: { production?: boolean; encryption?: boolean } = {}) {
  const fb = fakeFreshBooks();
  const alarms: number[] = [];
  t = createTestApp(
    {
      production: options.production ?? true,
      vars: options.encryption === false ? {} : { SETTINGS_ENCRYPTION_KEY: ENCRYPTION_KEY },
    },
    { fetch: fb.fetch, scheduleAlarm: (at) => void alarms.push(at) },
  );
  const setup = await t.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(setup.status, JSON.stringify(setup.json)).toBe(200);
  return { t, fb, alarms };
}

async function connect(app: NonNullable<typeof t>) {
  const res = await app.request("POST", "/api/import/freshbooks/connect", {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  const authorizeUrl = new URL(res.json.authorizeUrl);
  return { authorizeUrl, state: authorizeUrl.searchParams.get("state")! };
}

/** Runs alarm steps until the job stops, advancing a fake clock to each requested alarm time. */
async function drive(
  app: NonNullable<typeof t>,
  fetch: (input: string, init?: RequestInit) => Promise<Response>,
  clock: { now: number },
) {
  let steps = 0;
  for (; steps < 500; steps += 1) {
    const { nextRunAt } = await runImportStep({
      sqlite: app.sqlite,
      storage: app.storage,
      fetch,
      now: () => clock.now,
    });
    if (nextRunAt === null) break;
    clock.now = Math.max(clock.now, nextRunAt);
  }
  return steps;
}

const count = (app: NonNullable<typeof t>, table: string, where = "1 = 1") =>
  (app.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number })
    .n;

describe("Import from FreshBooks (in-app)", () => {
  it("connects with OAuth, imports in alarm steps, and re-runs idempotently without touching local records", async () => {
    const { t: app, fb, alarms } = await setupApp();
    const responses: string[] = [];
    const track = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(method, path, body);
      responses.push(JSON.stringify(res.json), res.headers.get("location") ?? "");
      return res;
    };

    // A client created in Freshbos before the import.
    expect(
      (await track("POST", "/api/resources/clients", { organization: "Hooli Local" })).status,
    ).toBe(201);

    // Status before connecting: the redirect URI to register, no connection, no job.
    const before = await track("GET", "/api/import/freshbooks");
    expect(before.status).toBe(200);
    expect(before.json.redirectUri).toBe(
      "https://books.example.com/api/import/freshbooks/callback",
    );
    expect(before.json.redirectUriIsHttps).toBe(true);
    expect(before.json.connection).toBeNull();

    // Connect: the authorize URL carries our client id, redirect URI and a state.
    const res = await app.request("POST", "/api/import/freshbooks/connect", {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    responses.push(JSON.stringify(res.json));
    const authorizeUrl = new URL(res.json.authorizeUrl);
    const state = authorizeUrl.searchParams.get("state")!;
    expect(authorizeUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(
      "https://books.example.com/api/import/freshbooks/callback",
    );
    expect(state.length).toBeGreaterThan(20);

    // FreshBooks redirects back with a code: tokens are exchanged and the businesses discovered.
    const cb = await track(
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe("/settings/import?connected=1");
    expect(fb.state.issued).toBe(1);

    // The same state can't be used again.
    const replay = await track(
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    expect(replay.status).toBe(303);
    expect(replay.headers.get("location")).toMatch(/^\/settings\/import\?error=/);
    expect(fb.state.issued).toBe(1);

    // Two businesses: the user must pick one before importing.
    const connected = await track("GET", "/api/import/freshbooks");
    expect(connected.json.connection).toMatchObject({
      clientId: CLIENT_ID,
      clientSecretSet: true,
      connected: true,
      selectedBusinessId: null,
    });
    expect(connected.json.connection.businesses.map((b: { name: string }) => b.name)).toEqual([
      "Acme GmbH",
      "Globex Holdings",
    ]);
    expect((await track("POST", "/api/import/freshbooks/start", {})).status).toBe(409);
    expect(
      (await track("POST", "/api/import/freshbooks/business", { businessId: "999" })).status,
    ).toBe(404);
    const picked = await track("POST", "/api/import/freshbooks/business", { businessId: "77" });
    expect(picked.json.connection.selectedBusinessId).toBe("77");

    // Start: a queued job and an alarm request.
    const started = await track("POST", "/api/import/freshbooks/start", { mode: "merge" });
    expect(started.status, JSON.stringify(started.json)).toBe(202);
    expect(started.json.job).toMatchObject({
      status: "queued",
      business: { id: "77", name: "Acme GmbH" },
    });
    expect(alarms.length).toBe(1);
    expect((await track("POST", "/api/import/freshbooks/start", {})).status).toBe(409);

    // Drive the job through its alarm steps.
    const clock = { now: Date.now() };
    const firstStep = await runImportStep({
      sqlite: app.sqlite,
      storage: app.storage,
      fetch: fb.fetch,
      now: () => clock.now,
    });
    expect(firstStep.nextRunAt).toBe(clock.now);
    const afterOne = (await track("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(afterOne.status).toBe("running");
    expect(afterOne.progress.resources.find((r) => r.id === "identity")?.status).toBe("done");

    const steps = await drive(app, fb.fetch, clock);
    expect(steps).toBeGreaterThan(5);

    const done = (await track("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(done.status, JSON.stringify(done.errors)).toBe("completed");
    const clients = done.progress.resources.find((r) => r.id === "clients")!;
    expect(clients).toMatchObject({
      status: "done",
      pages: 2,
      totalPages: 2,
      fetched: 3,
      imported: 3,
    });
    expect(done.progress.resources.find((r) => r.id === "invoices")).toMatchObject({
      status: "done",
      imported: 2,
    });
    expect(done.progress.files).toEqual({ total: 2, downloaded: 2, failed: 0 });

    // The 429 was honoured: one wait, for at least Retry-After.
    expect(
      done.errors.some((e) => e.message.includes("429")),
      JSON.stringify(done.errors),
    ).toBe(true);
    const clientPageCalls = fb.calls.filter(
      (c) => c.url.pathname.endsWith("/users/clients") && c.url.searchParams.get("page") === "2",
    );
    expect(clientPageCalls.length).toBe(2);

    // The expired token was refreshed with the refresh token, and the new one used.
    expect(
      fb.calls.some(
        (c) =>
          c.body?.grant_type === "refresh_token" && c.body.refresh_token === "REFRESH-TOKEN-ONE",
      ),
    ).toBe(true);
    expect(
      fb.calls.filter((c) => c.url.pathname.endsWith("/invoices/invoices")).map((c) => c.auth),
    ).toEqual(["Bearer ACCESS-TOKEN-ONE", "Bearer ACCESS-TOKEN-TWO"]);

    // Imported rows.
    expect(
      app.sqlite.prepare("SELECT organization FROM clients ORDER BY organization").all(),
    ).toEqual([
      { organization: "Globex Corp" },
      { organization: "Hooli Local" },
      { organization: "Initech LLC" },
      { organization: "Umbrella Ltd" },
    ]);
    expect(count(app, "invoices")).toBe(2);
    expect(count(app, "payments")).toBe(1);
    expect(count(app, "expenses")).toBe(1);
    expect(
      app.sqlite.prepare("SELECT company_name, base_currency FROM business_settings").all(),
    ).toEqual([{ company_name: TEST_BUSINESS.name, base_currency: TEST_BUSINESS.currency }]);

    // Receipt and logo are in file storage (R2), linked to their records.
    const files = app.sqlite
      .prepare(
        "SELECT source_id, local_path, storage_status, media_type, byte_length FROM files ORDER BY source_id",
      )
      .all();
    expect(files).toEqual([
      {
        source_id: "expense-attachment:900",
        local_path: "blobs/expense-attachment-900.pdf",
        storage_status: "downloaded",
        media_type: "application/pdf",
        byte_length: PDF.byteLength,
      },
      {
        source_id: "logo:77",
        local_path: "blobs/logo-77.png",
        storage_status: "downloaded",
        media_type: "image/png",
        byte_length: PNG.byteLength,
      },
    ]);
    expect(app.storage.objects.get("blobs/expense-attachment-900.pdf")).toEqual(PDF);
    expect(app.storage.objects.get("blobs/logo-77.png")).toEqual(PNG);
    const receipt = await app.app.request(
      "https://books.example.com/api/files/expense-attachment%3A900/content",
      {
        headers: { Cookie: app.getCookie() },
      },
    );
    expect(receipt.status).toBe(200);
    expect(new Uint8Array(await receipt.arrayBuffer())).toEqual(PDF);

    // Secrets are stored sealed.
    const stored = app.sqlite
      .prepare("SELECT client_secret, access_token, refresh_token FROM freshbooks_connections")
      .get() as Record<string, string>;
    for (const value of Object.values(stored)) expect(value.startsWith("enc:v1:")).toBe(true);

    // Re-run (merge): nothing duplicated, the local client survives, files are not downloaded again.
    const snapshot = () =>
      ["clients", "invoices", "payments", "expenses", "files", "file_links", "source_records"].map(
        (table) => count(app, table),
      );
    const counts = snapshot();
    const downloadsBefore = fb.calls.filter((c) => c.url.hostname === "my.freshbooks.com").length;
    expect((await track("POST", "/api/import/freshbooks/start", { mode: "merge" })).status).toBe(
      202,
    );
    await drive(app, fb.fetch, clock);
    const rerun = (await track("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(rerun.status).toBe("completed");
    expect(rerun.progress.resources.find((r) => r.id === "clients")).toMatchObject({
      fetched: 3,
      imported: 0,
      skipped: 3,
    });
    expect(snapshot()).toEqual(counts);
    expect(fb.calls.filter((c) => c.url.hostname === "my.freshbooks.com").length).toBe(
      downloadsBefore,
    );

    // Re-run (refresh): FreshBooks' copy overwrites imported rows, still no duplicates or deletions.
    fb.state.clients[0] = { ...fb.state.clients[0]!, organization: "Globex Corporation" };
    expect((await track("POST", "/api/import/freshbooks/start", { mode: "refresh" })).status).toBe(
      202,
    );
    await drive(app, fb.fetch, clock);
    expect(((await track("GET", "/api/import/freshbooks")).json.job as ImportJobView).status).toBe(
      "completed",
    );
    expect(snapshot()).toEqual(counts);
    expect(
      app.sqlite.prepare("SELECT organization FROM clients WHERE source_id = '4101'").get(),
    ).toEqual({ organization: "Globex Corporation" });
    expect(count(app, "clients", "organization = 'Hooli Local'")).toBe(1);

    // Disconnect deletes the stored secret and tokens; imported records stay.
    const disconnected = await track("POST", "/api/import/freshbooks/disconnect");
    expect(disconnected.json.connection).toBeNull();
    expect(count(app, "freshbooks_connections")).toBe(0);
    expect(count(app, "clients")).toBe(4);

    // No response ever carried a secret or token.
    const everything = responses.join("\n");
    for (const secret of [
      CLIENT_SECRET,
      "ACCESS-TOKEN-ONE",
      "ACCESS-TOKEN-TWO",
      "REFRESH-TOKEN-ONE",
      "REFRESH-TOKEN-TWO",
      "good-code",
    ]) {
      expect(everything.includes(secret), `response leaked ${secret}`).toBe(false);
    }
  });

  it("never overwrites a record created in Freshbos that has the same id as a FreshBooks record", async () => {
    const { t: app, fb } = await setupApp();
    // Created in Freshbos before the import: it gets id 1.
    expect(
      (await app.request("POST", "/api/resources/clients", { organization: "Hooli Local" })).json
        .data.sourceId,
    ).toBe("1");
    fb.state.clients[0] = { ...fb.state.clients[0]!, id: 1 };
    const { state } = await connect(app);
    await app.request(
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    await app.request("POST", "/api/import/freshbooks/business", { businessId: "77" });
    await app.request("POST", "/api/import/freshbooks/start", {});
    await drive(app, fb.fetch, { now: Date.now() });

    const job = (await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(job.status).toBe("completed");
    expect(job.progress.resources.find((r) => r.id === "clients")).toMatchObject({
      fetched: 3,
      imported: 2,
      conflicts: 1,
    });
    expect(
      job.errors.some(
        (e) =>
          e.step === "Clients" &&
          e.message.includes("records created in Freshbos already use these ids: 1"),
      ),
    ).toBe(true);
    expect(
      app.sqlite.prepare("SELECT organization FROM clients WHERE source_id = '1'").get(),
    ).toEqual({ organization: "Hooli Local" });
  });

  it("does not mistake a category that came in with an expense for one created in Freshbos", async () => {
    const { t: app, fb } = await setupApp();
    const travel = { categoryid: 8801, id: 8801, category: "Travel", parentid: null, vis_state: 0 };
    const meals = { categoryid: 8802, id: 8802, category: "Meals", parentid: null, vis_state: 0 };
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const path = new URL(input).pathname;
      const list = (key: string, items: unknown[]) =>
        Response.json({
          response: { result: { [key]: items, page: 1, pages: 1, total: items.length } },
        });
      if (path === "/accounting/account/AbC1/expenses/expenses") {
        return list("expenses", [
          {
            expenseid: 7731,
            vendor: "Paper Supply Co",
            amount: { amount: "42.50", code: "EUR" },
            date: "2026-01-08",
            categoryid: 8801,
            category: travel,
          },
        ]);
      }
      if (path === "/accounting/account/AbC1/expenses/categories")
        return list("categories", [travel, meals]);
      return fb.fetch(input, init);
    };
    const { state } = await connect(app);
    await app.request(
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    await app.request("POST", "/api/import/freshbooks/business", { businessId: "77" });
    await app.request("POST", "/api/import/freshbooks/start", {});
    await drive(app, fetch, { now: Date.now() });

    const job = (await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(job.status).toBe("completed");
    expect(job.progress.resources.find((r) => r.id === "expenseCategories")).toMatchObject({
      fetched: 2,
      conflicts: 0,
    });
    expect(job.errors.filter((e) => e.message.includes("records created in Freshbos"))).toEqual([]);
    expect(count(app, "source_records", "endpoint_id = 'expenseCategories'")).toBe(2);
  });

  it("shows FreshBooks' denial even when its error_description is very long", async () => {
    const { t: app } = await setupApp();
    const { state } = await connect(app);
    const res = await app.request(
      "GET",
      `/api/import/freshbooks/callback?error=access_denied&error_description=${"x".repeat(1500)}&state=${encodeURIComponent(state)}`,
    );
    expect(res.status).toBe(303);
    expect(
      new URL(res.headers.get("location")!, "https://books.example.com").searchParams.get("error"),
    ).toBe("FreshBooks access was not granted.");
  });

  it("cancels, then resumes from the saved cursor on retry", async () => {
    const { t: app, fb } = await setupApp();
    const { state } = await connect(app);
    await app.request(
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    await app.request("POST", "/api/import/freshbooks/business", { businessId: "77" });
    await app.request("POST", "/api/import/freshbooks/start", {});
    const clock = { now: Date.now() };
    const deps = {
      sqlite: app.sqlite,
      storage: app.storage,
      fetch: fb.fetch,
      now: () => clock.now,
    };
    await runImportStep(deps); // identity
    await runImportStep(deps); // businessMemberships is folded into identity; this is clients page 1

    const cancelled = await app.request("POST", "/api/import/freshbooks/cancel");
    expect(cancelled.json.job.status).toBe("cancelled");
    const position = cancelled.json.job.step;
    expect(await runImportStep(deps)).toEqual({ nextRunAt: null });
    expect((await app.request("GET", "/api/import/freshbooks")).json.job.step).toEqual(position);

    const retried = await app.request("POST", "/api/import/freshbooks/retry");
    expect(retried.status).toBe(202);
    expect(retried.json.job).toMatchObject({ status: "queued", step: position });
    await drive(app, fb.fetch, clock);
    const job = (await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(job.status).toBe("completed");
    expect(job.progress.resources.find((r) => r.id === "clients")).toMatchObject({
      fetched: 3,
      imported: 3,
    });
  });

  it("stops as failed after repeated rate limiting, and retry picks up from there", async () => {
    const { t: app, fb } = await setupApp();
    const { state } = await connect(app);
    await app.request(
      "GET",
      `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    await app.request("POST", "/api/import/freshbooks/business", { businessId: "77" });
    await app.request("POST", "/api/import/freshbooks/start", {});
    const clock = { now: Date.now() };
    const busy = async (input: string, init?: RequestInit) =>
      input.includes("/users/clients")
        ? new Response("busy", { status: 503, headers: { "Retry-After": "1" } })
        : fb.fetch(input, init);
    await drive(app, busy, clock);
    const failed = (await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView;
    expect(failed.status).toBe("failed");
    expect(failed.attempts).toBe(MAX_ATTEMPTS);
    expect(failed.step.id).toBe("clients");

    await app.request("POST", "/api/import/freshbooks/retry");
    await drive(app, fb.fetch, clock);
    expect(
      ((await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView).status,
    ).toBe("completed");
  });

  it("refuses to store FreshBooks secrets in production without SETTINGS_ENCRYPTION_KEY", async () => {
    const { t: app } = await setupApp({ encryption: false });
    const res = await app.request("POST", "/api/import/freshbooks/connect", {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    expect(res.status).toBe(503);
    expect(res.json.error).toContain("SETTINGS_ENCRYPTION_KEY");
    expect(count(app, "freshbooks_connections")).toBe(0);
    expect((await app.request("GET", "/api/import/freshbooks")).json.encryption).toEqual({
      enabled: false,
      required: true,
      canStore: false,
    });
  });

  it("reports a FreshBooks refusal on the callback without storing tokens", async () => {
    const { t: app, fb } = await setupApp();
    const { state } = await connect(app);
    const denied = await app.request(
      "GET",
      `/api/import/freshbooks/callback?error=access_denied&state=${encodeURIComponent(state)}`,
    );
    expect(denied.status).toBe(303);
    const errorOf = (res: { headers: Headers }) =>
      new URL(res.headers.get("location")!, "https://books.example.com").searchParams.get("error");
    expect(errorOf(denied)).toBe("FreshBooks access was not granted.");
    const bad = await connect(app);
    const wrongCode = await app.request(
      "GET",
      `/api/import/freshbooks/callback?code=bad-code&state=${encodeURIComponent(bad.state)}`,
    );
    expect(errorOf(wrongCode)).toContain("invalid_grant");
    expect((await app.request("GET", "/api/import/freshbooks")).json.connection.connected).toBe(
      false,
    );
    expect(fb.state.issued).toBe(0);
  });
});

describe("OAuth state", () => {
  it("is single-use, bound to the session and expires", async () => {
    const { t: app } = await setupApp();
    const session = { userSourceId: "u-1", token: "session-a" };
    const now = Date.now();

    const s1 = createOAuthState(app.sqlite, session, now);
    expect(consumeOAuthState(app.sqlite, s1, session, now + 1000)).toBe(true);
    expect(consumeOAuthState(app.sqlite, s1, session, now + 1000)).toBe(false);

    const s2 = createOAuthState(app.sqlite, session, now);
    expect(consumeOAuthState(app.sqlite, s2, { ...session, token: "session-b" }, now)).toBe(false);
    // A failed attempt burns it too.
    expect(consumeOAuthState(app.sqlite, s2, session, now)).toBe(false);

    const s3 = createOAuthState(app.sqlite, session, now);
    expect(consumeOAuthState(app.sqlite, s3, { ...session, userSourceId: "u-2" }, now)).toBe(false);

    const s4 = createOAuthState(app.sqlite, session, now);
    expect(consumeOAuthState(app.sqlite, s4, session, now + OAUTH_STATE_TTL_MS + 1)).toBe(false);

    // Stored hashed.
    const s5 = createOAuthState(app.sqlite, session, now);
    expect(
      JSON.stringify(app.sqlite.prepare("SELECT * FROM freshbooks_oauth_states").all()),
    ).not.toContain(s5);
  });

  it("is limited to owners and admins", () => {
    const allowed = (role: string) =>
      checkApiEndpointPermission(
        "POST",
        "/api/import/freshbooks/start",
        resolveMemberPermissions(role),
      ).allowed;
    expect(allowed("owner")).toBe(true);
    expect(allowed("admin")).toBe(true);
    expect(allowed("manager")).toBe(false);
    expect(allowed("accountant")).toBe(false);
    expect(allowed("employee")).toBe(false);
  });
});
