/**
 * FreshBooks API client built on `fetch`, so it runs in the Worker (the in-app import job in the
 * database Durable Object) and in Node (the CLI export, src/scripts/lib/freshbooks-client.ts).
 *
 * - Retries 429/5xx and network errors with exponential backoff, respecting Retry-After. A caller
 *   that must not sleep (the Durable Object job) sets `maxInlineWaitMs: 0`: the client then throws a
 *   `FreshBooksApiError` with `retryAfterMs` and the caller reschedules itself.
 * - On a 401 it calls `refresh()` once per request and retries with the new access token.
 * - Times out stalled requests.
 *
 * Also holds the OAuth helpers (authorize URL, code/refresh-token exchange) and users/me parsing.
 */
import type { EndpointDefinition, FreshBooksBase } from "../../shared/types";

export const FRESHBOOKS_API_BASE = "https://api.freshbooks.com";
export const FRESHBOOKS_AUTHORIZE_URL = "https://auth.freshbooks.com/oauth/authorize";
export const FRESHBOOKS_TOKEN_URL = `${FRESHBOOKS_API_BASE}/auth/oauth/token`;
export const FRESHBOOKS_USERS_ME_PATH = "/auth/api/v1/users/me";
/** Where expense receipts are downloaded from (`<url>/<attachment jwt>`). */
export const FRESHBOOKS_ATTACHMENT_URL = "https://my.freshbooks.com/service/uploads/attachments";
/** Where the business logo is downloaded from (`<url>/<image jwt>`). */
export const FRESHBOOKS_IMAGE_URL = "https://my.freshbooks.com/service/uploads/images";

/** Where every FreshBooks request goes. Always the real FreshBooks, except for a local mock in development. */
export type FreshBooksHosts = {
  apiBase: string;
  authorizeUrl: string;
  tokenUrl: string;
  attachmentUrl: string;
  imageUrl: string;
};

export const FRESHBOOKS_HOSTS: FreshBooksHosts = {
  apiBase: FRESHBOOKS_API_BASE,
  authorizeUrl: FRESHBOOKS_AUTHORIZE_URL,
  tokenUrl: FRESHBOOKS_TOKEN_URL,
  attachmentUrl: FRESHBOOKS_ATTACHMENT_URL,
  imageUrl: FRESHBOOKS_IMAGE_URL,
};

/**
 * The FreshBooks hosts for this install. `FRESHBOOKS_API_BASE_URL` points every FreshBooks URL
 * (OAuth authorize and token, API, file downloads) at one other origin, e.g. a local mock server
 * for end-to-end tests. It is honoured ONLY when ENVIRONMENT is "development"; in production it is
 * ignored and the real FreshBooks is always used.
 */
export function freshbooksHosts(env: {
  production: boolean;
  vars?: Record<string, unknown>;
}): FreshBooksHosts {
  const override = env.vars?.FRESHBOOKS_API_BASE_URL;
  if (env.production || typeof override !== "string" || !override.trim()) return FRESHBOOKS_HOSTS;
  let base: string;
  try {
    const url = new URL(override.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return FRESHBOOKS_HOSTS;
    base = url.origin;
  } catch {
    return FRESHBOOKS_HOSTS;
  }
  return {
    apiBase: base,
    authorizeUrl: `${base}/oauth/authorize`,
    tokenUrl: `${base}/auth/oauth/token`,
    attachmentUrl: `${base}/service/uploads/attachments`,
    imageUrl: `${base}/service/uploads/images`,
  };
}

/** Read-only scopes the import needs. */
export const FRESHBOOKS_IMPORT_SCOPES = [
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

const DEFAULT_MAX_ATTEMPTS = 6;
const DEFAULT_TIMEOUT_MS = 60_000;

type Query = Record<
  string,
  string | number | boolean | Array<string | number | boolean> | undefined
>;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** An HTTP error from FreshBooks. `retryAfterMs` is set for 429/5xx/network errors that are worth retrying later. */
export class FreshBooksApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "FreshBooksApiError";
  }

  get retryable(): boolean {
    return this.retryAfterMs !== null;
  }
}

/** Account/business ids that FreshBooks URLs are built from. Read at request time, so callers may fill them in later. */
export type FreshBooksIds = {
  accountId?: string | null;
  businessId?: string | null;
  businessUuid?: string | null;
};

export type FreshBooksClientOptions = {
  /** The current access token (a function, so a refreshed token is picked up). */
  accessToken: string | (() => string);
  ids: FreshBooksIds;
  /** Gets a new access token after a 401. Return null when it can't. */
  refresh?: () => Promise<string | null>;
  fetch?: FetchLike;
  maxAttempts?: number;
  /** Longest wait (ms) the client sleeps before a retry. Longer waits throw instead. Default: no limit. */
  maxInlineWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  log?: (message: string) => void;
  /** Default: the real FreshBooks (see `freshbooksHosts`). */
  hosts?: FreshBooksHosts;
};

export type FreshBooksPage = {
  data: unknown[];
  raw: unknown;
  page: number;
  pages: number;
  total: number;
  perPage: number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function backoffMs(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}

/** Retry-After in ms (seconds or an HTTP date), or null. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export class FreshBooksClient {
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: FreshBooksClientOptions) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private token(): string {
    const t = this.options.accessToken;
    return typeof t === "function" ? t() : t;
  }

  /**
   * GETs (or sends) `url` with the bearer token: retries, backoff and token refresh as described
   * above. Returns the successful response; throws FreshBooksApiError otherwise.
   */
  async request(url: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    const method = init.method ?? "GET";
    const maxAttempts = this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const maxInlineWait = this.options.maxInlineWaitMs ?? Number.POSITIVE_INFINITY;
    const sleep = this.options.sleep ?? defaultSleep;
    let refreshed = false;
    let lastError: FreshBooksApiError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response: Response;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.token()}`,
          Accept: "application/json",
        };
        if (init.body !== undefined) headers["Content-Type"] = "application/json";
        response = await this.fetchFn(url, {
          method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        });
      } catch (error) {
        const wait = backoffMs(attempt);
        lastError = new FreshBooksApiError(
          `FreshBooks ${method} ${redact(url)} failed: ${errorText(error)}`,
          0,
          wait,
        );
        if (attempt >= maxAttempts || wait > maxInlineWait) throw lastError;
        await sleep(wait);
        continue;
      }

      if (response.status === 401 && !refreshed && this.options.refresh) {
        refreshed = true;
        await response.body?.cancel().catch(() => undefined);
        const next = await this.options.refresh();
        if (next) {
          this.options.log?.("Refreshed the FreshBooks access token.");
          attempt -= 1; // a refresh is not a failed attempt
          continue;
        }
        throw new FreshBooksApiError(
          "FreshBooks rejected the access token and it could not be refreshed. Connect FreshBooks again.",
          401,
        );
      }

      if (response.status === 429 || response.status >= 500) {
        const text = await response.text().catch(() => "");
        const wait = parseRetryAfter(response.headers.get("retry-after")) ?? backoffMs(attempt);
        lastError = new FreshBooksApiError(
          `FreshBooks ${method} ${redact(url)} failed: ${response.status} ${response.statusText}${text ? `\n${text.slice(0, 500)}` : ""}`,
          response.status,
          wait,
        );
        if (attempt >= maxAttempts || wait > maxInlineWait) throw lastError;
        await sleep(wait);
        continue;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new FreshBooksApiError(
          `FreshBooks ${method} ${redact(url)} failed: ${response.status} ${response.statusText}${text ? `\n${text.slice(0, 500)}` : ""}`,
          response.status,
        );
      }
      return response;
    }

    throw lastError ?? new FreshBooksApiError(`FreshBooks ${method} ${redact(url)} failed`, 0);
  }

  async requestJson<T = unknown>({
    endpoint,
    path,
    query,
    method = "GET",
    body,
  }: {
    endpoint?: Pick<EndpointDefinition, "base">;
    path: string;
    query?: Query;
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: unknown;
  }): Promise<T> {
    const url = this.buildUrl(endpoint?.base ?? "accounting", path, query);
    const response = await this.request(url, { method, body });
    const text = await response.text();
    return text ? (JSON.parse(text) as T) : ({} as T);
  }

  /** Downloads a file (receipt, logo). */
  async download(url: string): Promise<{ bytes: Uint8Array; contentType: string | null }> {
    const response = await this.request(url);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      bytes,
      contentType: response.headers.get("content-type")?.split(";")[0]?.trim() || null,
    };
  }

  async fetchPage(endpoint: EndpointDefinition, page = 1, perPage = 100): Promise<FreshBooksPage> {
    return this.fetchPageWithOptions(endpoint, page, perPage, true);
  }

  async fetchPageWithoutIncludes(
    endpoint: EndpointDefinition,
    page = 1,
    perPage = 100,
  ): Promise<FreshBooksPage> {
    return this.fetchPageWithOptions(endpoint, page, perPage, false);
  }

  private async fetchPageWithOptions(
    endpoint: EndpointDefinition,
    page: number,
    perPage: number,
    withIncludes: boolean,
  ): Promise<FreshBooksPage> {
    const query: Query = {};
    if (endpoint.supportsPagination) {
      query.page = page;
      query.per_page = Math.min(perPage, 100);
    }
    if (withIncludes && endpoint.includes?.length) query["include[]"] = [...endpoint.includes];

    const raw = await this.requestJson({ endpoint, path: endpoint.path, query });
    return parsePage(endpoint, raw, page);
  }

  buildUrl(base: FreshBooksBase, resourcePath: string, query: Query = {}): string {
    const url = new URL(
      `${(this.options.hosts ?? FRESHBOOKS_HOSTS).apiBase}${basePath(base, this.options.ids)}${resourcePath}`,
    );
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value])
        url.searchParams.append(key, String(item));
    }
    return url.toString();
  }
}

/** Turns a raw list response into records and pagination. */
export function parsePage(
  endpoint: Pick<EndpointDefinition, "collectionKey">,
  raw: unknown,
  requestedPage = 1,
): FreshBooksPage {
  const result = unwrapResult(raw);
  const collection = endpoint.collectionKey ? getNested(result, endpoint.collectionKey) : undefined;
  const data = Array.isArray(collection)
    ? collection
    : endpoint.collectionKey
      ? []
      : [result].filter(Boolean);
  const pagination = getPagination(result);
  return {
    data,
    raw,
    page: pagination.page ?? requestedPage,
    pages: pagination.pages ?? 1,
    total: pagination.total ?? data.length,
    perPage: pagination.perPage ?? data.length,
  };
}

function basePath(base: FreshBooksBase, ids: FreshBooksIds): string {
  const need = (value: string | null | undefined, what: string) => {
    if (!value) throw new Error(`FreshBooks ${what} is required.`);
    return encodeURIComponent(value);
  };
  switch (base) {
    case "accounting":
      return `/accounting/account/${need(ids.accountId, "account id")}`;
    case "accountingBusiness":
      return `/accounting/businesses/${need(ids.businessUuid, "business UUID")}`;
    case "projects":
      return `/projects/business/${need(ids.businessId, "business id")}`;
    case "timetracking":
      return `/timetracking/business/${need(ids.businessId, "business id")}`;
    case "events":
      return `/events/account/${need(ids.accountId, "account id")}`;
    case "payments":
      return `/payments/account/${need(ids.accountId, "account id")}`;
    case "comments":
      return `/comments/business/${need(ids.businessId, "business id")}`;
    case "auth":
      return "";
  }
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

export type FreshBooksAppCredentials = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

export type FreshBooksTokens = {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms when the access token expires, when FreshBooks said. */
  expiresAt: number | null;
  scope: string | null;
};

export function buildAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: string[];
  hosts?: FreshBooksHosts;
}): string {
  const url = new URL((params.hosts ?? FRESHBOOKS_HOSTS).authorizeUrl);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", (params.scopes ?? FRESHBOOKS_IMPORT_SCOPES).join(" "));
  url.searchParams.set("state", params.state);
  return url.toString().replaceAll("+", "%20");
}

/** Exchanges an authorization code or a refresh token for tokens. */
export async function requestTokens(
  app: FreshBooksAppCredentials,
  grant: { code: string } | { refreshToken: string },
  options: { fetch?: FetchLike; now?: number; timeoutMs?: number; hosts?: FreshBooksHosts } = {},
): Promise<FreshBooksTokens> {
  const fetchFn = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const body =
    "code" in grant
      ? { grant_type: "authorization_code", code: grant.code }
      : { grant_type: "refresh_token", refresh_token: grant.refreshToken };
  let response: Response;
  try {
    response = await fetchFn((options.hosts ?? FRESHBOOKS_HOSTS).tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        ...body,
        client_id: app.clientId,
        client_secret: app.clientSecret,
        redirect_uri: app.redirectUri,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    throw new FreshBooksApiError(
      `Could not reach FreshBooks: ${errorText(error)}`,
      0,
      backoffMs(1),
    );
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    // FreshBooks answers {"error": "...", "error_description": "..."}; never echo anything else back.
    let reason = `${response.status} ${response.statusText}`.trim();
    try {
      const parsed = JSON.parse(text) as { error?: unknown; error_description?: unknown };
      const detail = [parsed.error, parsed.error_description]
        .filter((v) => typeof v === "string" && v)
        .join(": ");
      if (detail) reason = `${reason} (${detail.slice(0, 200)})`;
    } catch {
      // not JSON
    }
    const retryAfter =
      response.status === 429 || response.status >= 500
        ? (parseRetryAfter(response.headers.get("retry-after")) ?? backoffMs(1))
        : null;
    throw new FreshBooksApiError(
      `FreshBooks token request failed: ${reason}`,
      response.status,
      retryAfter,
    );
  }
  const json = JSON.parse(text) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
    created_at?: unknown;
  };
  if (typeof json.access_token !== "string" || !json.access_token) {
    throw new FreshBooksApiError("FreshBooks did not return an access token.", 502);
  }
  const issuedAt =
    typeof json.created_at === "number" ? json.created_at * 1000 : (options.now ?? Date.now());
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : Number(json.expires_in);
  return {
    accessToken: json.access_token,
    refreshToken:
      typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? issuedAt + expiresIn * 1000 : null,
    scope: typeof json.scope === "string" ? json.scope : null,
  };
}

// ---------------------------------------------------------------------------
// users/me
// ---------------------------------------------------------------------------

/** A FreshBooks business the signed-in FreshBooks user belongs to. */
export type FreshBooksBusiness = {
  businessId: string;
  businessUuid: string | null;
  accountId: string | null;
  name: string;
  role: string | null;
  baseCurrency: string | null;
};

/** The businesses in a users/me response (the user may belong to several). */
export function listBusinesses(usersMe: unknown): FreshBooksBusiness[] {
  const root = isRecord(usersMe) && isRecord(usersMe.response) ? usersMe.response : usersMe;
  const memberships =
    isRecord(root) && Array.isArray(root.business_memberships) ? root.business_memberships : [];
  const out: FreshBooksBusiness[] = [];
  for (const membership of memberships) {
    if (!isRecord(membership)) continue;
    const business = isRecord(membership.business) ? membership.business : membership;
    const id = business.id ?? business.business_id ?? business.businessid;
    if (id === undefined || id === null || id === "") continue;
    const str = (v: unknown) => (v === undefined || v === null || v === "" ? null : String(v));
    out.push({
      businessId: String(id),
      businessUuid: str(business.business_uuid ?? business.uuid),
      accountId: str(business.account_id),
      name: str(business.name) ?? `Business ${String(id)}`,
      role: str(membership.role),
      baseCurrency: str(business.base_currency_code ?? business.currency_code),
    });
  }
  return out;
}

/** The FreshBooks identity id of the user in a users/me response. */
export function usersMeIdentityId(usersMe: unknown): string | null {
  const root = isRecord(usersMe) && isRecord(usersMe.response) ? usersMe.response : usersMe;
  if (!isRecord(root)) return null;
  const id = root.identity_id ?? root.id;
  return id === undefined || id === null || id === "" ? null : String(id);
}

// ---------------------------------------------------------------------------

function unwrapResult(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const response = raw.response;
  if (isRecord(response) && "result" in response) return response.result;
  return raw;
}

function getNested(value: unknown, key: string): unknown {
  if (!isRecord(value)) return undefined;
  if (key in value) return value[key];
  for (const child of Object.values(value)) {
    const found = getNested(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function getPagination(value: unknown): {
  page?: number;
  pages?: number;
  total?: number;
  perPage?: number;
} {
  if (!isRecord(value)) return {};
  const pages = isRecord(value.pages) ? value.pages : isRecord(value.meta) ? value.meta : value;
  return {
    page: toNumber(pages.page),
    pages: toNumber(pages.pages),
    total: toNumber(pages.total),
    perPage: toNumber(pages.per_page ?? pages.size),
  };
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) return Number(value);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The URL for error messages: host and path only (no query), with attachment JWTs removed. */
function redact(url: string): string {
  let shown = url;
  try {
    const parsed = new URL(url);
    shown = `${parsed.host}${parsed.pathname}`;
  } catch {
    // keep as is
  }
  return shown.replace(/(\/uploads\/(?:attachments|images)\/)[^/?#]+/, "$1…");
}
