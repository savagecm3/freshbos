// Typed API client + React Query hooks for the Freshbos UI.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCanRead } from "./can";

export type Raw = Record<string, unknown>;

/** Error thrown for any non-2xx API response. `message` is the server's `error` text when it sent one. */
export class ApiError extends Error {
  status: number;
  body: unknown;
  /** Path of the request that failed (no origin), when known. */
  path: string | null;
  constructor(status: number, message: string, body?: unknown, path: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

function pathOf(url: string): string | null {
  try {
    return url ? new URL(url, "http://localhost").pathname : null;
  } catch {
    return null;
  }
}

/** Throws an ApiError unless the response is 2xx. Extracts `{ error }` / `{ message }` from JSON bodies. */
export async function ensureOk(res: Response): Promise<Response> {
  if (res.ok) return res;
  const text = await res.text().catch(() => "");
  let body: unknown = text;
  let message = text || `${res.status} ${res.statusText}`;
  try {
    body = JSON.parse(text);
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      const m = b.error ?? b.message;
      if (typeof m === "string" && m) message = m;
    }
  } catch {
    // non-JSON body; keep the raw text
  }
  if (res.status === 401 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("freshbos:unauthorized"));
  }
  throw new ApiError(res.status, message, body, pathOf(res.url));
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await ensureOk(await fetch(path, { credentials: "same-origin" }));
  return res.json() as Promise<T>;
}

export async function apiSend<T>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await ensureOk(
    await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

/** Human-readable message for any thrown value. */
export function errorMessage(err: unknown, fallback = "Something went wrong"): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

// ---- Response/record types ----

export type ListResponse<T> = { data: T[] };
export type DetailResponse<T> = { data: T; raw?: Raw | null };

export type DashboardSummary = {
  clients?: { count: number };
  invoices?: { count: number; total: number | null };
  estimates?: { count: number; total: number | null };
  payments?: { count: number; total: number | null };
  expenses?: { count: number; total: number | null };
};

export type ClientRow = {
  id: number;
  sourceId: string;
  organization: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  currencyCode: string | null;
  /** The client's language (BCP 47 code): their documents and emails are written in it. */
  language?: string | null;
  visibilityState: number | null;
  updatedAt: string | null;
  /** The client's own late-payment reminders and late fee, when set (src/shared/late-payments). */
  lateRemindersJson?: unknown;
  lateFeeJson?: unknown;
  rawJson?: Raw;
};

export type InvoiceRow = {
  id: number;
  sourceId: string;
  clientSourceId: string | null;
  invoiceNumber: string | null;
  status: string | null;
  paymentStatus: string | null;
  currencyCode: string | null;
  amount: string | null;
  outstanding: string | null;
  paidAmount?: string | null;
  discountValue?: string | null;
  discountTotal?: string | null;
  poNumber?: string | null;
  createDate: string | null;
  dueDate: string | null;
  updatedAt: string | null;
  visibilityState: number | null;
  /** Stored line rows (amounts and tax amounts as the server worked them out). */
  lines?: Raw[];
  /** This invoice's late-payment reminders and late fee (FreshBooks shapes, src/shared/late-payments). */
  lateRemindersJson?: unknown;
  lateFeeJson?: unknown;
  rawJson?: Raw;
};

export type EstimateRow = {
  id: number;
  sourceId: string;
  clientSourceId: string | null;
  estimateNumber: string | null;
  status: string | null;
  uiStatus: string | null;
  currencyCode: string | null;
  amount: string | null;
  discountValue?: string | null;
  discountTotal?: string | null;
  poNumber?: string | null;
  invoiced?: boolean | null;
  description?: string | null;
  /** The project the estimate was converted to or assigned to. */
  projectSourceId?: string | null;
  createDate: string | null;
  updatedAt: string | null;
  /** Stored line rows (amounts and tax amounts as the server worked them out). */
  lines?: Raw[];
  rawJson?: Raw;
};

export type PaymentRow = {
  id: number;
  sourceId: string;
  invoiceSourceId: string | null;
  clientSourceId: string | null;
  type: string | null;
  currencyCode: string | null;
  amount: string | null;
  date: string | null;
  rawJson?: Raw;
};

export type ExpenseRow = {
  id?: number;
  source_id?: string;
  sourceId?: string;
  vendor: string | null;
  notes: string | null;
  amount: string | null;
  currency_code?: string | null;
  currencyCode?: string | null;
  date: string | null;
  category_name?: string | null;
  categorySourceId?: string | null;
  category_source_id?: string | null;
  client_source_id?: string | null;
  account_name?: string | null;
  has_receipt?: number | null;
  hasReceipt?: number | boolean | null;
  billable?: number | boolean | null;
  status?: number | null;
  storage_status?: string | null;
  visibility_state?: number | null;
  rawJson?: Raw;
};

/** Generic businessResources-shaped row (items, projects, services, taxes, timeEntries, creditNotes…). */
export type GenericRow = {
  id: number;
  endpointId: string;
  sourceId: string;
  sourceNumber: string | null;
  title: string | null;
  clientSourceId: string | null;
  projectSourceId: string | null;
  invoiceSourceId: string | null;
  status: string | null;
  type: string | null;
  currencyCode: string | null;
  amount: string | null;
  balance: string | null;
  startDate: string | null;
  endDate: string | null;
  issueDate: string | null;
  dueDate: string | null;
  updatedAt: string | null;
  rawJson?: Raw;
  /** Names sent with the record for members who can't read Clients or Team Members: */
  /** time entries and projects: the client's name. */
  clientName?: string | null;
  /** Time entries: who logged it. */
  memberName?: string | null;
  /** Projects: the project manager's name and the project team (names only). */
  projectManagerName?: string | null;
  team?: Array<{ userSourceId: string; name: string }>;
};

// ---- Hooks ----

export function useDashboard() {
  const canRead = useCanRead();
  return useQuery({
    enabled: canRead("/api/dashboard"),
    queryKey: ["dashboard"],
    queryFn: () => apiGet<DashboardSummary>("/api/dashboard"),
  });
}

/** Server-side filters for GET /api/resources/:resource (archived/deleted rows are excluded by default). */
export type ResourceListOptions = {
  includeArchived?: boolean;
  includeDeleted?: boolean;
  visibilityState?: number;
  status?: string;
  clientSourceId?: string;
  projectSourceId?: string;
  invoiceSourceId?: string;
  currencyCode?: string;
};

export function resourceListUrl(
  resource: string,
  query?: string,
  list?: ResourceListOptions,
): string {
  const qs = new URLSearchParams();
  if (query) qs.set("q", query);
  if (list?.includeArchived) qs.set("includeArchived", "true");
  if (list?.includeDeleted) qs.set("includeDeleted", "true");
  if (list?.visibilityState !== undefined) qs.set("visibilityState", String(list.visibilityState));
  if (list?.status) qs.set("status", list.status);
  if (list?.clientSourceId) qs.set("clientSourceId", list.clientSourceId);
  if (list?.projectSourceId) qs.set("projectSourceId", list.projectSourceId);
  if (list?.invoiceSourceId) qs.set("invoiceSourceId", list.invoiceSourceId);
  if (list?.currencyCode) qs.set("currency", list.currencyCode);
  const search = qs.toString();
  return `/api/resources/${encodeURIComponent(resource)}${search ? `?${search}` : ""}`;
}

export function useResourceList<T = GenericRow>(
  resource: string,
  query?: string,
  opts?: { enabled?: boolean; list?: ResourceListOptions },
) {
  const url = resourceListUrl(resource, query, opts?.list);
  const canRead = useCanRead();
  return useQuery({
    // Roles that can't read this resource skip the request (the list stays empty) instead of a 403 toast.
    enabled: (opts?.enabled ?? true) && canRead(url),
    // Keep the ["resources", resource, query] prefix so existing invalidations still match.
    queryKey: opts?.list
      ? ["resources", resource, query ?? "", opts.list]
      : ["resources", resource, query ?? ""],
    queryFn: () => apiGet<ListResponse<T>>(url).then((r) => r.data),
  });
}

export function useResource<T = GenericRow>(resource: string, sourceId: string | undefined) {
  const canRead = useCanRead();
  return useQuery({
    enabled: Boolean(sourceId) && canRead(`/api/resources/${resource}/_`),
    queryKey: ["resource", resource, sourceId],
    queryFn: () =>
      apiGet<DetailResponse<T>>(
        `/api/resources/${encodeURIComponent(resource)}/${encodeURIComponent(sourceId ?? "")}`,
      ),
  });
}

export function useExpenses(
  params?: { vendor?: string; category?: string; receipt?: string; includeArchived?: boolean },
  opts?: { enabled?: boolean },
) {
  const qs = new URLSearchParams();
  // Archived (vis_state 2) and deleted (1) expenses too, for the "View Archived / deleted" lists.
  if (params?.includeArchived) qs.set("includeArchived", "true");
  if (params?.vendor) qs.set("vendor", params.vendor);
  if (params?.category) qs.set("category", params.category);
  if (params?.receipt) qs.set("receipt", params.receipt);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const canRead = useCanRead();
  return useQuery({
    enabled: (opts?.enabled ?? true) && canRead("/api/expenses"),
    queryKey: ["expenses", suffix],
    queryFn: () => apiGet<ListResponse<ExpenseRow>>(`/api/expenses${suffix}`).then((r) => r.data),
  });
}

/** Resources whose writes also change another resource's list. */
const LINKED_RESOURCES: Record<string, string[]> = {
  // A manual journal entry writes (and deletes) its lines in journalEntryDetails.
  manualJournalEntries: ["journalEntryDetails"],
  // A payment recomputes its invoice and the client's balances, and an overpayment creates,
  // resizes or removes the client's Overpayment credit.
  payments: ["invoices", "creditNotes", "clients"],
  invoices: ["creditNotes", "clients"],
  creditNotes: ["clients"],
};

function invalidateResource(qc: ReturnType<typeof useQueryClient>, resource: string) {
  for (const r of [resource, ...(LINKED_RESOURCES[resource] ?? [])]) {
    qc.invalidateQueries({ queryKey: ["resources", r] });
    qc.invalidateQueries({ queryKey: ["resource", r] });
  }
  qc.invalidateQueries({ queryKey: ["expenses"] });
  qc.invalidateQueries({ queryKey: ["dashboard"] });
  // Reports and the report-backed dashboard widgets read every resource.
  qc.invalidateQueries({ queryKey: ["report"] });
  qc.invalidateQueries({ queryKey: ["dashboard-pl"] });
  qc.invalidateQueries({ queryKey: ["dashboard-revenue-streams"] });
}

export function useDeleteResource(resource: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sourceId: string) => apiSend(`/api/resources/${resource}/${sourceId}`, "DELETE"),
    onSuccess: () => invalidateResource(qc, resource),
  });
}

export function useCreateResource<T = unknown>(resource: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiSend<{ ok: boolean; data: T }>(`/api/resources/${resource}`, "POST", body),
    onSuccess: () => invalidateResource(qc, resource),
  });
}

export function useUpdateResource<T = unknown>(resource: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sourceId, body }: { sourceId: string; body: Record<string, unknown> }) =>
      apiSend<{ ok: boolean; data: T }>(`/api/resources/${resource}/${sourceId}`, "PUT", body),
    onSuccess: () => invalidateResource(qc, resource),
  });
}

export function useSettingsSection<T = Record<string, unknown>>(section: string) {
  const canRead = useCanRead();
  return useQuery({
    enabled: canRead(`/api/settings/${section}`),
    queryKey: ["settings", section],
    queryFn: () => apiGet<T>(`/api/settings/${section}`),
  });
}

export function useSaveSettings(section: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) => apiSend(`/api/settings/${section}`, "PUT", body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings", section] }),
  });
}

/**
 * Who a document email greets ("Hi Jane,"): the contact's first name, else the organisation, as
 * FreshBooks does and as the server's {{client_first_name}} does.
 */
export function emailGreetingName(
  client?: {
    firstName?: string | null;
    contactName?: string | null;
    organization?: string | null;
  } | null,
): string {
  const first =
    (client?.firstName ?? "").trim() || (client?.contactName ?? "").trim().split(/\s+/)[0] || "";
  return first || (client?.organization ?? "").trim();
}

/** Build a sourceId -> display name map for clients (used to resolve clientSourceId on rows). */
export function clientNameMap(clients: ClientRow[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const c of clients ?? []) {
    const name =
      c.organization ||
      [c.firstName, c.lastName].filter(Boolean).join(" ") ||
      c.email ||
      c.sourceId;
    map.set(c.sourceId, name);
  }
  return map;
}
