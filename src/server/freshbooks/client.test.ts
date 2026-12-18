import { describe, expect, it } from "vite-plus/test";
import { freshBooksEndpoints } from "../../shared/freshbooks-endpoints";
import {
  buildAuthorizeUrl,
  FreshBooksApiError,
  FreshBooksClient,
  FRESHBOOKS_HOSTS,
  freshbooksHosts,
  listBusinesses,
  parseRetryAfter,
  requestTokens,
} from "./client";
import type { FetchLike } from "./client";

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

function scripted(responses: Array<(url: string, init?: RequestInit) => Response>) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchFn: FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization") });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${url}`);
    return next(url, init);
  };
  return { calls, fetchFn };
}

const ids = { accountId: "AbC1", businessId: "77", businessUuid: "uuid-77" };

describe("FreshBooksClient", () => {
  it("waits for Retry-After on a 429, then succeeds", async () => {
    const sleeps: number[] = [];
    const { calls, fetchFn } = scripted([
      () => new Response("slow down", { status: 429, headers: { "Retry-After": "3" } }),
      () => json({ response: { result: { clients: [{ id: 1 }], page: 1, pages: 1, total: 1 } } }),
    ]);
    const client = new FreshBooksClient({
      accessToken: "t1",
      ids,
      fetch: fetchFn,
      sleep: async (ms) => void sleeps.push(ms),
    });
    const page = await client.fetchPage({
      id: "clients",
      label: "Clients",
      base: "accounting",
      path: "/users/clients",
      collectionKey: "clients",
      scopes: ["x"],
      supportsPagination: true,
      exportable: true,
    });
    expect(page.data).toEqual([{ id: 1 }]);
    expect(sleeps).toEqual([3000]);
    expect(calls[0]!.url).toBe(
      "https://api.freshbooks.com/accounting/account/AbC1/users/clients?page=1&per_page=100",
    );
  });

  it("asks FreshBooks for the recurring profile fields it leaves out by default", async () => {
    const { calls, fetchFn } = scripted([
      () => json({ response: { result: { invoice_profiles: [], page: 1, pages: 1, total: 0 } } }),
    ]);
    const client = new FreshBooksClient({ accessToken: "t1", ids, fetch: fetchFn });
    await client.fetchPage(
      freshBooksEndpoints.find((endpoint) => endpoint.id === "invoiceProfiles")!,
    );
    expect(new URL(calls[0]!.url).searchParams.getAll("include[]")).toEqual([
      "lines",
      "next_issue_date",
      "presentation",
    ]);
  });

  it("throws a retryable error instead of sleeping when inline waits are disabled", async () => {
    const { fetchFn } = scripted([
      () => new Response("", { status: 429, headers: { "Retry-After": "30" } }),
    ]);
    const client = new FreshBooksClient({
      accessToken: "t1",
      ids,
      fetch: fetchFn,
      maxInlineWaitMs: 0,
    });
    const error = await client.requestJson({ path: "/users/clients" }).catch((e) => e);
    expect(error).toBeInstanceOf(FreshBooksApiError);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 30_000, retryable: true });
  });

  it("refreshes the token once on a 401 and retries", async () => {
    let token = "expired";
    const { calls, fetchFn } = scripted([
      () => new Response("", { status: 401 }),
      () => json({ ok: true }),
    ]);
    const client = new FreshBooksClient({
      accessToken: () => token,
      ids,
      fetch: fetchFn,
      refresh: async () => (token = "fresh"),
    });
    expect(await client.requestJson({ path: "/x" })).toEqual({ ok: true });
    expect(calls.map((c) => c.auth)).toEqual(["Bearer expired", "Bearer fresh"]);
  });

  it("fails clearly when the token can't be refreshed", async () => {
    const { fetchFn } = scripted([() => new Response("", { status: 401 })]);
    const client = new FreshBooksClient({
      accessToken: "t",
      ids,
      fetch: fetchFn,
      refresh: async () => null,
    });
    await expect(client.requestJson({ path: "/x" })).rejects.toMatchObject({
      status: 401,
      retryable: false,
    });
  });

  it("keeps attachment tokens out of error messages", async () => {
    const { fetchFn } = scripted([() => new Response("gone", { status: 404 })]);
    const client = new FreshBooksClient({ accessToken: "t", ids, fetch: fetchFn });
    const error = (await client
      .download("https://my.freshbooks.com/service/uploads/attachments/aaa.bbb.ccc")
      .catch((e) => e)) as Error;
    expect(error.message).not.toContain("aaa.bbb.ccc");
  });
});

describe("FreshBooks OAuth helpers", () => {
  it("builds the authorize URL with state and read-only scopes", () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "cid",
        redirectUri: "https://books.example.com/api/import/freshbooks/callback",
        state: "s1",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://auth.freshbooks.com/oauth/authorize");
    expect(url.searchParams.get("state")).toBe("s1");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://books.example.com/api/import/freshbooks/callback",
    );
    expect(
      url.searchParams
        .get("scope")!
        .split(" ")
        .every((s) => s.endsWith(":read")),
    ).toBe(true);
  });

  it("exchanges a code and computes the expiry", async () => {
    let sent: Record<string, unknown> = {};
    const fetchFn: FetchLike = async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return json({
        access_token: "a",
        refresh_token: "r",
        expires_in: 43200,
        scope: "user:profile:read",
      });
    };
    const tokens = await requestTokens(
      { clientId: "c", clientSecret: "s", redirectUri: "https://x.example.com/cb" },
      { code: "abc" },
      { fetch: fetchFn, now: 1_000 },
    );
    expect(sent).toMatchObject({
      grant_type: "authorization_code",
      code: "abc",
      client_id: "c",
      client_secret: "s",
    });
    expect(tokens).toEqual({
      accessToken: "a",
      refreshToken: "r",
      expiresAt: 1_000 + 43_200_000,
      scope: "user:profile:read",
    });
  });

  it("reports a rejected code without echoing the response body", async () => {
    const fetchFn: FetchLike = async () =>
      json(
        { error: "invalid_grant", error_description: "The code is invalid", access_token: "never" },
        { status: 400, statusText: "Bad Request" },
      );
    const error = (await requestTokens(
      { clientId: "c", clientSecret: "s", redirectUri: "https://x.example.com/cb" },
      { code: "bad" },
      { fetch: fetchFn },
    ).catch((e) => e)) as Error;
    expect(error.message).toContain("invalid_grant");
    expect(error.message).not.toContain("never");
  });

  it("lists the businesses in users/me", () => {
    const me = {
      response: {
        id: 5,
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
          { role: "employee", business: { id: 78, name: "Globex Corp", account_id: "XyZ2" } },
        ],
      },
    };
    expect(listBusinesses(me)).toEqual([
      {
        businessId: "77",
        businessUuid: "uuid-77",
        accountId: "AbC1",
        name: "Acme GmbH",
        role: "owner",
        baseCurrency: "EUR",
      },
      {
        businessId: "78",
        businessUuid: null,
        accountId: "XyZ2",
        name: "Globex Corp",
        role: "employee",
        baseCurrency: null,
      },
    ]);
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(
      parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", Date.parse("2026-01-01T00:00:00Z")),
    ).toBe(10_000);
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe("freshbooksHosts", () => {
  const vars = { FRESHBOOKS_API_BASE_URL: "http://localhost:5390/ignored-path" };

  it("never honours the base-URL override in production", () => {
    expect(freshbooksHosts({ production: true, vars })).toEqual(FRESHBOOKS_HOSTS);
    expect(freshbooksHosts({ production: false })).toEqual(FRESHBOOKS_HOSTS);
    expect(
      freshbooksHosts({
        production: false,
        vars: { FRESHBOOKS_API_BASE_URL: "javascript:alert(1)" },
      }),
    ).toEqual(FRESHBOOKS_HOSTS);
  });

  it("points every FreshBooks URL at the override in development", async () => {
    const hosts = freshbooksHosts({ production: false, vars });
    expect(hosts.apiBase).toBe("http://localhost:5390");
    expect(
      buildAuthorizeUrl({ clientId: "c", redirectUri: "http://localhost/cb", state: "s", hosts }),
    ).toMatch(/^http:\/\/localhost:5390\/oauth\/authorize\?/);
    const { calls, fetchFn } = scripted([
      () => json({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
      () => json({ response: {} }),
    ]);
    await requestTokens(
      { clientId: "c", clientSecret: "s", redirectUri: "http://localhost/cb" },
      { code: "x" },
      { fetch: fetchFn, hosts },
    );
    await new FreshBooksClient({ accessToken: "a", ids: {}, fetch: fetchFn, hosts }).requestJson({
      endpoint: { base: "auth" },
      path: "/auth/api/v1/users/me",
    });
    expect(calls.map((c) => c.url)).toEqual([
      "http://localhost:5390/auth/oauth/token",
      "http://localhost:5390/auth/api/v1/users/me",
    ]);
  });
});
