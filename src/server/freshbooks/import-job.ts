/**
 * The in-app FreshBooks import job. A full import can take thousands of API calls, far more than one
 * request may make, so it runs inside the database Durable Object as a resumable state machine:
 *
 *   start/retry op ──▶ job row (status "queued") + DO alarm
 *   alarm() ──▶ runImportStep(): ONE bounded chunk (one page of one resource, a few dependent
 *               lookups, or a few file downloads), then saves the cursor and progress in SQLite and
 *               returns when the next alarm should fire.
 *
 * Everything the job needs survives a restart: the step index, page and cursor are in
 * `freshbooks_import_jobs`, and the Durable Object re-arms the alarm on startup.
 *
 * - Access tokens are refreshed shortly before they expire, and again after any 401.
 * - 429 / 5xx / network errors never sleep inside the alarm: the job goes to "waiting" and the next
 *   alarm fires after Retry-After (or exponential backoff). After MAX_ATTEMPTS failures in a row it
 *   stops as "failed" and "Retry" resumes it from the same place.
 * - A resource FreshBooks refuses (e.g. 403 for a missing scope) is marked skipped, like the CLI does.
 * - Records are written with the same importers as the CLI (src/importers), so re-runs are
 *   idempotent and never touch records created in Freshbos.
 * - Receipts and the logo are downloaded into the FILES bucket through FileStorage.
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { isRecord, resolveImportIdentity, stringOrNull } from "../../importers/context";
import type { ImportContext, ImportIdentity } from "../../importers/context";
import {
  cleanupStaleRows,
  importBusinessSettings,
  importLogoFile,
  importRecordBatch,
  linkTimeEntriesToInvoices,
  logoFileSourceId,
  recordSourceExport,
} from "../../importers/records";
import type { BatchResult, ImportMode } from "../../importers/records";
import { allFreshBooksEndpoints } from "../../shared/freshbooks-endpoints";
import type { EndpointDefinition } from "../../shared/types";
import { ALLOWED_UPLOAD_TYPES, sniffMediaType } from "../file-storage";
import type { FileStorage } from "../file-storage";
import {
  backoffMs,
  FRESHBOOKS_HOSTS,
  FRESHBOOKS_USERS_ME_PATH,
  FreshBooksApiError,
  FreshBooksClient,
  parsePage,
  requestTokens,
} from "./client";
import type { FetchLike, FreshBooksHosts } from "./client";
import { CredentialsUnavailableError, loadCredentials, saveTokens } from "./store";
import type { FreshBooksCredentials } from "./store";

/** Consecutive retryable failures before the job stops as "failed". */
export const MAX_ATTEMPTS = 8;
/** Parents looked up per alarm for dependent resources (service rates, invoice payment options). */
export const DEPENDENT_CHUNK = 10;
/** Files downloaded per alarm. */
export const FILE_CHUNK = 5;
/** Files larger than this are skipped (and reported). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Refresh the access token when it expires within this window. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_STORED_ERRORS = 50;

export type JobStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
const ACTIVE_STATUSES: JobStatus[] = ["queued", "running", "waiting"];

type Step =
  | { kind: "identity"; id: "identity"; label: string }
  | { kind: "list"; id: string; label: string; endpoint: EndpointDefinition }
  | {
      kind: "dependent";
      id: string;
      label: string;
      endpoint: EndpointDefinition;
      parentEndpointId: string;
      pathTemplate: string;
    }
  | { kind: "finalize"; id: "finalize"; label: string }
  | { kind: "files"; id: "files"; label: string };

/** Lookups made once per parent record, in the same order as the CLI export. */
const DEPENDENT: Record<string, { parentEndpointId: string; pathTemplate: string }> = {
  serviceRates: { parentEndpointId: "services", pathTemplate: "service/{id}/rate" },
  invoicePaymentOptions: {
    parentEndpointId: "invoices",
    pathTemplate: "invoice/{id}/payment_options",
  },
};

/** Every step of an import, in order. users/me comes first: it identifies the business. */
export const IMPORT_STEPS: Step[] = [
  { kind: "identity", id: "identity", label: "Account and business" },
  ...allFreshBooksEndpoints
    .filter(
      (endpoint) =>
        endpoint.exportable && endpoint.id !== "users" && endpoint.id !== "businessMemberships",
    )
    .map((endpoint): Step => {
      const dependent = DEPENDENT[endpoint.id];
      return dependent
        ? { kind: "dependent", id: endpoint.id, label: endpoint.label, endpoint, ...dependent }
        : { kind: "list", id: endpoint.id, label: endpoint.label, endpoint };
    }),
  { kind: "finalize", id: "finalize", label: "Linking records and business settings" },
  { kind: "files", id: "files", label: "Receipts and logo" },
];

export type ResourceProgress = {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "skipped";
  pages: number;
  totalPages: number | null;
  fetched: number;
  imported: number;
  skipped: number;
  /** Not imported: a record created in Freshbos already has the same id. */
  conflicts: number;
  error?: string;
};

export type JobProgress = {
  resources: ResourceProgress[];
  files: { total: number | null; downloaded: number; failed: number };
};

export type JobError = { at: string; step: string; message: string };

type JobRow = {
  id: string;
  status: JobStatus;
  mode: ImportMode;
  business_id: string;
  business_name: string | null;
  account_id: string | null;
  business_uuid: string | null;
  identity_json: string | null;
  step_index: number;
  page: number;
  cursor: string | null;
  attempts: number;
  next_run_at: number | null;
  progress_json: string;
  errors_json: string;
  last_error: string | null;
  started_by: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
};

/** The job as the API returns it. */
export type ImportJobView = {
  id: string;
  status: JobStatus;
  mode: ImportMode;
  business: { id: string; name: string | null };
  step: { index: number; total: number; id: string | null; label: string | null; page: number };
  progress: JobProgress;
  totals: { fetched: number; imported: number; skipped: number };
  errors: JobError[];
  lastError: string | null;
  attempts: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export type ImportJobDeps = {
  sqlite: SqliteDatabase;
  storage: FileStorage;
  fetch?: FetchLike;
  /** Default: the real FreshBooks. A local mock only in development (see `freshbooksHosts`). */
  hosts?: FreshBooksHosts;
  now?: () => number;
  /** Runs once the job completes (the Durable Object records imported invoices' stock: inventory.ts). */
  onCompleted?: () => void;
};

export class ImportJobError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ImportJobError";
  }
}

// ---------------------------------------------------------------------------
// Reading and changing jobs (called from ops)
// ---------------------------------------------------------------------------

function nowOf(deps: Pick<ImportJobDeps, "now">): number {
  return deps.now?.() ?? Date.now();
}

function latestRow(sqlite: SqliteDatabase): JobRow | null {
  return (
    (sqlite
      .prepare("SELECT * FROM freshbooks_import_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as JobRow | undefined) ?? null
  );
}

function activeRow(sqlite: SqliteDatabase): JobRow | null {
  const row = latestRow(sqlite);
  return row && ACTIVE_STATUSES.includes(row.status) ? row : null;
}

function emptyProgress(): JobProgress {
  return {
    resources: IMPORT_STEPS.filter(
      (s) => s.kind === "list" || s.kind === "dependent" || s.kind === "identity",
    ).map((s) => ({
      id: s.id,
      label: s.label,
      status: "pending",
      pages: 0,
      totalPages: null,
      fetched: 0,
      imported: 0,
      skipped: 0,
      conflicts: 0,
    })),
    files: { total: null, downloaded: 0, failed: 0 },
  };
}

function parseJson<T>(json: string | null, fallback: T): T {
  try {
    return json ? (JSON.parse(json) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function toView(row: JobRow): ImportJobView {
  const progress = parseJson<JobProgress>(row.progress_json, emptyProgress());
  const step = IMPORT_STEPS[row.step_index] ?? null;
  const totals = progress.resources.reduce(
    (acc, r) => ({
      fetched: acc.fetched + r.fetched,
      imported: acc.imported + r.imported,
      skipped: acc.skipped + r.skipped,
    }),
    { fetched: 0, imported: 0, skipped: 0 },
  );
  return {
    id: row.id,
    status: row.status,
    mode: row.mode,
    business: { id: row.business_id, name: row.business_name },
    step: {
      index: row.step_index,
      total: IMPORT_STEPS.length,
      id: step?.id ?? null,
      label: step?.label ?? null,
      page: row.page,
    },
    progress,
    totals,
    errors: parseJson<JobError[]>(row.errors_json, []),
    lastError: row.last_error,
    attempts: row.attempts,
    nextRunAt:
      row.next_run_at && ACTIVE_STATUSES.includes(row.status)
        ? new Date(row.next_run_at).toISOString()
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function getLatestJob(sqlite: SqliteDatabase): ImportJobView | null {
  const row = latestRow(sqlite);
  return row ? toView(row) : null;
}

/** When the Durable Object alarm should next fire for the active job, or null when there is none. */
export function pendingAlarmAt(sqlite: SqliteDatabase, now = Date.now()): number | null {
  const row = activeRow(sqlite);
  if (!row) return null;
  return Math.max(row.next_run_at ?? now, now);
}

/** Creates a new job for the selected business. Fails while another job is active. */
export function startImport(
  deps: ImportJobDeps,
  options: { mode: ImportMode; startedBy: string; credentials: FreshBooksCredentials },
): ImportJobView {
  const { sqlite } = deps;
  if (activeRow(sqlite))
    throw new ImportJobError(
      409,
      "An import is already running. Cancel it first, or wait for it to finish.",
    );
  const { credentials } = options;
  if (!credentials.tokens) throw new ImportJobError(409, "Connect FreshBooks first.");
  const business = credentials.businesses.find(
    (b) => b.businessId === credentials.selectedBusinessId,
  );
  if (!business) throw new ImportJobError(409, "Choose which FreshBooks business to import first.");
  if (!business.accountId)
    throw new ImportJobError(
      409,
      "FreshBooks did not return an account id for this business, so it can't be imported.",
    );

  const now = nowOf(deps);
  const iso = new Date(now).toISOString();
  const id = `fb-import-${iso.replaceAll(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  sqlite
    .prepare(
      `INSERT INTO freshbooks_import_jobs (
        id, status, mode, business_id, business_name, account_id, business_uuid, step_index, page,
        attempts, next_run_at, progress_json, errors_json, started_by, created_at, updated_at
      ) VALUES (?, 'queued', ?, ?, ?, ?, ?, 0, 1, 0, ?, ?, '[]', ?, ?, ?)`,
    )
    .run(
      id,
      options.mode,
      business.businessId,
      business.name,
      business.accountId,
      business.businessUuid,
      now,
      JSON.stringify(emptyProgress()),
      options.startedBy,
      iso,
      iso,
    );
  return toView(latestRow(sqlite)!);
}

/** Resumes the latest job from where it stopped (after a failure or a cancel). */
export function retryImport(deps: ImportJobDeps): ImportJobView {
  const { sqlite } = deps;
  const row = latestRow(sqlite);
  if (!row) throw new ImportJobError(404, "There is no import to retry.");
  if (ACTIVE_STATUSES.includes(row.status))
    throw new ImportJobError(409, "The import is already running.");
  if (row.status === "completed")
    throw new ImportJobError(409, "The last import finished. Start a new import instead.");
  const now = nowOf(deps);
  sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = 'queued', attempts = 0, next_run_at = ?, last_error = NULL, finished_at = NULL, updated_at = ? WHERE id = ?",
    )
    .run(now, new Date(now).toISOString(), row.id);
  return toView(latestRow(sqlite)!);
}

export function cancelImport(deps: ImportJobDeps): ImportJobView | null {
  const { sqlite } = deps;
  const row = activeRow(sqlite);
  if (!row) return getLatestJob(sqlite);
  const iso = new Date(nowOf(deps)).toISOString();
  sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = 'cancelled', next_run_at = NULL, finished_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(iso, iso, row.id);
  return toView(latestRow(sqlite)!);
}

// ---------------------------------------------------------------------------
// Running one step (called from the Durable Object alarm)
// ---------------------------------------------------------------------------

type StepState = { row: JobRow; progress: JobProgress; errors: JobError[] };

/** The synchronous part of a step, run after the network work if the job is still active. */
type Commit = (state: StepState) => {
  advance: boolean;
  page?: number;
  cursor?: string | null;
  identity?: ImportIdentity;
};

/**
 * Runs one bounded chunk of the active job. Returns when the next alarm should fire (epoch ms), or
 * null when no job needs more work. Never throws.
 */
export async function runImportStep(deps: ImportJobDeps): Promise<{ nextRunAt: number | null }> {
  const { sqlite } = deps;
  const startedAt = nowOf(deps);
  const row = activeRow(sqlite);
  if (!row) return { nextRunAt: null };
  // An alarm can fire early (e.g. one set by a start op while the job waits on a 429).
  if (row.next_run_at && row.next_run_at > startedAt) return { nextRunAt: row.next_run_at };

  const step = IMPORT_STEPS[row.step_index];
  if (!step) {
    finish(deps, row.id, "completed");
    runOnCompleted(deps);
    return { nextRunAt: null };
  }
  setStatus(deps, row.id, "running");

  let commit: Commit;
  try {
    const credentials = loadCredentials(sqlite);
    if (!credentials?.tokens)
      throw new ImportJobError(
        409,
        "FreshBooks is not connected. Connect FreshBooks again, then retry.",
      );
    const client = await clientFor(deps, credentials, row);
    commit = await prepareStep(deps, client, row, step);
  } catch (error) {
    return handleFailure(deps, row.id, step, error);
  }

  // The job may have been cancelled (or restarted) while this step waited on the network.
  const current = latestRow(sqlite);
  if (!current || current.id !== row.id || !ACTIVE_STATUSES.includes(current.status))
    return { nextRunAt: pendingAlarmAt(sqlite, nowOf(deps)) };

  try {
    const state: StepState = {
      row: current,
      progress: parseJson<JobProgress>(current.progress_json, emptyProgress()),
      errors: parseJson<JobError[]>(current.errors_json, []),
    };
    const result = commit(state);
    const resource = state.progress.resources.find((r) => r.id === step.id);
    if (resource && resource.status === "pending") resource.status = "running";
    if (result.advance && resource && resource.status === "running") resource.status = "done";
    const nextIndex = result.advance ? current.step_index + 1 : current.step_index;
    const now = nowOf(deps);
    const done = nextIndex >= IMPORT_STEPS.length;
    sqlite
      .prepare(
        `UPDATE freshbooks_import_jobs SET
          status = ?, step_index = ?, page = ?, cursor = ?, attempts = 0, next_run_at = ?,
          progress_json = ?, errors_json = ?, identity_json = COALESCE(?, identity_json),
          last_error = NULL, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        done ? "completed" : "running",
        nextIndex,
        result.advance ? 1 : (result.page ?? current.page),
        result.advance ? null : result.cursor !== undefined ? result.cursor : current.cursor,
        done ? null : now,
        JSON.stringify(state.progress),
        JSON.stringify(state.errors.slice(-MAX_STORED_ERRORS)),
        result.identity ? JSON.stringify(result.identity) : null,
        new Date(now).toISOString(),
        done ? new Date(now).toISOString() : null,
        current.id,
      );
    if (done) runOnCompleted(deps);
    return { nextRunAt: done ? null : now };
  } catch (error) {
    return handleFailure(deps, row.id, step, error);
  }
}

/** Builds an API client with a fresh access token; refreshes it (and saves the new one) when needed. */
async function clientFor(
  deps: ImportJobDeps,
  credentials: FreshBooksCredentials,
  row: JobRow,
): Promise<FreshBooksClient> {
  let tokens = credentials.tokens!;
  const refresh = async (): Promise<string> => {
    if (!tokens.refreshToken) {
      throw new ImportJobError(
        401,
        "The FreshBooks access token expired and there is no refresh token. Connect FreshBooks again, then retry.",
      );
    }
    try {
      tokens = await requestTokens(
        credentials,
        { refreshToken: tokens.refreshToken },
        { fetch: deps.fetch, now: nowOf(deps), hosts: deps.hosts },
      );
    } catch (error) {
      if (error instanceof FreshBooksApiError && error.retryable) throw error;
      throw new ImportJobError(
        401,
        "FreshBooks refused to refresh the access token. Connect FreshBooks again, then retry.",
      );
    }
    saveTokens(deps.sqlite, tokens);
    return tokens.accessToken;
  };
  if (tokens.expiresAt !== null && tokens.expiresAt - REFRESH_MARGIN_MS <= nowOf(deps))
    await refresh();
  return new FreshBooksClient({
    accessToken: () => tokens.accessToken,
    ids: {
      accountId: row.account_id,
      businessId: row.business_id,
      businessUuid: row.business_uuid,
    },
    refresh,
    fetch: deps.fetch,
    hosts: deps.hosts,
    // Never sleep inside an alarm: a 429 or 5xx reschedules the alarm instead.
    maxAttempts: 1,
    maxInlineWaitMs: 0,
    timeoutMs: 30_000,
  });
}

function importContext(deps: ImportJobDeps, row: JobRow, identity: ImportIdentity): ImportContext {
  return { sqlite: deps.sqlite, importedAt: row.created_at, identity };
}

function identityOf(row: JobRow): ImportIdentity {
  const identity = parseJson<ImportIdentity | null>(row.identity_json, null);
  if (!identity)
    throw new ImportJobError(
      500,
      "The import lost track of the FreshBooks business. Start a new import.",
    );
  return identity;
}

async function prepareStep(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Step,
): Promise<Commit> {
  switch (step.kind) {
    case "identity":
      return prepareIdentity(deps, client, row);
    case "list":
      return prepareList(deps, client, row, step);
    case "dependent":
      return prepareDependent(deps, client, row, step);
    case "finalize":
      return () => {
        const identity = identityOf(row);
        const ctx = importContext(deps, row, identity);
        linkTimeEntriesToInvoices(deps.sqlite);
        const logoId = importLogoFile(ctx, findImportedLogoSrc(deps.sqlite));
        importBusinessSettings(deps.sqlite, identity, logoId);
        return { advance: true };
      };
    case "files":
      return prepareFiles(deps, client, row);
  }
}

async function prepareIdentity(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
): Promise<Commit> {
  const raw = await client.requestJson({
    endpoint: { base: "auth" },
    path: FRESHBOOKS_USERS_ME_PATH,
  });
  return (state) => {
    const { sqlite } = deps;
    const users = parsePage({}, raw).data;
    const memberships = parsePage({ collectionKey: "business_memberships" }, raw).data;
    const fallbackCurrency =
      (
        sqlite
          .prepare(
            "SELECT base_currency FROM business_settings WHERE base_currency IS NOT NULL AND base_currency != '' LIMIT 1",
          )
          .get() as { base_currency: string } | undefined
      )?.base_currency ?? null;
    const identity = resolveImportIdentity(users, {
      businessId: row.business_id,
      accountId: row.account_id,
      baseCurrency: fallbackCurrency,
    });
    const ctx = importContext(deps, row, identity);
    cleanupStaleRows(sqlite);
    recordSourceExport(
      sqlite,
      {
        id: row.id,
        createdAt: row.created_at,
        accountId: row.account_id,
        businessId: row.business_id,
      },
      {
        id: row.id,
        createdAt: row.created_at,
        source: "freshbos-in-app-import",
        mode: row.mode,
        accountId: row.account_id,
        businessId: row.business_id,
      },
    );
    const a = importRecordBatch(ctx, { exportId: row.id, mode: row.mode }, "users", users);
    const b = importRecordBatch(
      ctx,
      { exportId: row.id, mode: row.mode },
      "businessMemberships",
      memberships,
    );
    const resource = state.progress.resources.find((r) => r.id === "identity")!;
    Object.assign(resource, {
      pages: 1,
      totalPages: 1,
      fetched: users.length + memberships.length,
    });
    const at = new Date(nowOf(deps)).toISOString();
    addBatch(state, resource, a, at);
    addBatch(state, resource, b, at);
    return { advance: true, identity };
  };
}

async function prepareList(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Extract<Step, { kind: "list" }>,
): Promise<Commit> {
  const { endpoint } = step;
  let page;
  try {
    page = await client.fetchPage(endpoint, row.page, 100);
  } catch (error) {
    if (!isSkippable(error)) throw error;
    // Some accounts reject optional includes; the CLI retries without them too.
    if (endpoint.includes?.length) {
      try {
        page = await client.fetchPageWithoutIncludes(endpoint, row.page, 100);
      } catch (retryError) {
        if (!isSkippable(retryError)) throw retryError;
        return skipResource(step, retryError);
      }
    } else {
      return skipResource(step, error);
    }
  }
  const fetched = page;
  return (state) => {
    const ctx = importContext(deps, row, identityOf(row));
    const result = importRecordBatch(
      ctx,
      { exportId: row.id, mode: row.mode },
      endpoint.id,
      fetched.data,
    );
    const resource = state.progress.resources.find((r) => r.id === step.id)!;
    resource.pages = row.page;
    resource.totalPages = endpoint.supportsPagination ? Math.max(fetched.pages || 1, row.page) : 1;
    resource.fetched += fetched.data.length;
    addBatch(state, resource, result, new Date(nowOf(deps)).toISOString());
    const more =
      endpoint.supportsPagination && row.page < (fetched.pages || 1) && fetched.data.length > 0;
    return more ? { advance: false, page: row.page + 1 } : { advance: true };
  };
}

async function prepareDependent(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Extract<Step, { kind: "dependent" }>,
): Promise<Commit> {
  const afterRowid = Number(row.cursor ?? 0);
  const parents = deps.sqlite
    .prepare(
      "SELECT rowid AS rid, source_id FROM source_records WHERE endpoint_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
    )
    .all(step.parentEndpointId, afterRowid, DEPENDENT_CHUNK) as Array<{
    rid: number;
    source_id: string;
  }>;
  const records: unknown[] = [];
  const problems: string[] = [];
  for (const parent of parents) {
    const path = `/${step.pathTemplate.replace("{id}", encodeURIComponent(parent.source_id))}`;
    try {
      const raw = await client.requestJson({ endpoint: step.endpoint, path });
      records.push({
        parentEndpointId: step.parentEndpointId,
        parentSourceId: parent.source_id,
        response: raw,
      });
    } catch (error) {
      if (!isSkippable(error)) throw error;
      if ((error as FreshBooksApiError).status !== 404)
        problems.push(`${step.parentEndpointId} ${parent.source_id}: ${errorMessage(error)}`);
    }
  }
  return (state) => {
    const resource = state.progress.resources.find((r) => r.id === step.id)!;
    if (records.length) {
      const result = importRecordBatch(
        importContext(deps, row, identityOf(row)),
        { exportId: row.id, mode: row.mode },
        step.id,
        records,
      );
      addBatch(state, resource, result, new Date(nowOf(deps)).toISOString());
    }
    resource.fetched += records.length;
    resource.pages += parents.length ? 1 : 0;
    for (const message of problems)
      state.errors.push({ at: new Date(nowOf(deps)).toISOString(), step: step.label, message });
    const last = parents.at(-1);
    return parents.length < DEPENDENT_CHUNK || !last
      ? { advance: true }
      : { advance: false, cursor: String(last.rid) };
  };
}

type FileRow = {
  rid: number;
  source_id: string;
  source_jwt: string | null;
  media_type: string | null;
  raw_json: string | null;
};

async function prepareFiles(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
): Promise<Commit> {
  const { sqlite, storage } = deps;
  const identity = identityOf(row);
  const logoId = logoFileSourceId(identity);
  const pendingWhere = `storage_status != 'downloaded' AND ((source_id LIKE 'expense-attachment:%' AND source_jwt IS NOT NULL AND source_jwt != '') OR source_id = ?)`;
  const afterRowid = Number(row.cursor ?? 0);
  const files = sqlite
    .prepare(
      `SELECT rowid AS rid, source_id, source_jwt, media_type, raw_json FROM files WHERE rowid > ? AND ${pendingWhere} ORDER BY rowid LIMIT ?`,
    )
    .all(afterRowid, logoId, FILE_CHUNK) as FileRow[];
  const total =
    row.cursor === null
      ? (
          sqlite.prepare(`SELECT count(*) AS n FROM files WHERE ${pendingWhere}`).get(logoId) as {
            n: number;
          }
        ).n
      : null;

  const downloaded: Array<{
    sourceId: string;
    key: string;
    sha256: string;
    byteLength: number;
    mediaType: string;
  }> = [];
  const failed: Array<{ sourceId: string; message: string }> = [];
  for (const file of files) {
    const isLogo = file.source_id === logoId;
    const jwt = isLogo ? logoJwt(file.raw_json) : file.source_jwt;
    if (!jwt) {
      failed.push({
        sourceId: file.source_id,
        message: "FreshBooks did not give a download link for this file.",
      });
      continue;
    }
    const hosts = deps.hosts ?? FRESHBOOKS_HOSTS;
    const url = `${isLogo ? hosts.imageUrl : hosts.attachmentUrl}/${jwt}`;
    try {
      const { bytes, contentType } = await client.download(url);
      if (bytes.byteLength === 0) throw new Error("FreshBooks returned an empty file.");
      if (bytes.byteLength > MAX_FILE_BYTES)
        throw new Error(`The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      const mediaType =
        sniffMediaType(bytes) ?? contentType ?? file.media_type ?? "application/octet-stream";
      const ext = ALLOWED_UPLOAD_TYPES[mediaType] ?? ".bin";
      const idPart = isLogo
        ? `logo-${safeKeyPart(identity.businessSourceId)}`
        : `expense-attachment-${safeKeyPart(file.source_id.slice("expense-attachment:".length))}`;
      const key = `blobs/${idPart}${ext}`;
      await storage.put(key, bytes, mediaType);
      downloaded.push({
        sourceId: file.source_id,
        key,
        sha256: await sha256Hex(bytes),
        byteLength: bytes.byteLength,
        mediaType,
      });
    } catch (error) {
      if (error instanceof FreshBooksApiError && (error.retryable || error.status === 401))
        throw error;
      failed.push({ sourceId: file.source_id, message: errorMessage(error) });
    }
  }

  return (state) => {
    if (total !== null) state.progress.files.total = total;
    const update = sqlite.prepare(
      `UPDATE files SET local_path = ?, sha256 = ?, byte_length = ?, media_type = ?, storage_status = 'downloaded', downloaded_at = ?
       WHERE source_id = ?`,
    );
    const at = new Date(nowOf(deps)).toISOString();
    for (const file of downloaded)
      update.run(file.key, file.sha256, file.byteLength, file.mediaType, at, file.sourceId);
    state.progress.files.downloaded += downloaded.length;
    state.progress.files.failed += failed.length;
    for (const f of failed)
      state.errors.push({ at, step: "Receipts and logo", message: `${f.sourceId}: ${f.message}` });
    const last = files.at(-1);
    return files.length < FILE_CHUNK || !last
      ? { advance: true }
      : { advance: false, cursor: String(last.rid) };
  };
}

/** Adds a batch's counts to a resource, and reports records that clash with records created in Freshbos. */
function addBatch(state: StepState, resource: ResourceProgress, result: BatchResult, at: string) {
  resource.imported += result.imported;
  resource.skipped += result.skipped;
  if (result.conflicts.length) {
    resource.conflicts = (resource.conflicts ?? 0) + result.conflicts.length;
    state.errors.push({
      at,
      step: resource.label,
      message: `Not imported, because records created in Freshbos already use these ids: ${result.conflicts.slice(0, 20).join(", ")}${result.conflicts.length > 20 ? ", …" : ""}`,
    });
  }
}

function skipResource(step: Step, error: unknown): Commit {
  return (state) => {
    const resource = state.progress.resources.find((r) => r.id === step.id);
    const message = errorMessage(error);
    if (resource) Object.assign(resource, { status: "skipped", error: message });
    state.errors.push({
      at: new Date().toISOString(),
      step: step.label,
      message: `Skipped: ${message}`,
    });
    return { advance: true };
  };
}

/** A FreshBooks refusal that retrying won't fix (403 scope, 404, 400): skip, like the CLI export. */
function isSkippable(error: unknown): boolean {
  return (
    error instanceof FreshBooksApiError &&
    !error.retryable &&
    error.status !== 401 &&
    error.status >= 400 &&
    error.status < 500
  );
}

function handleFailure(
  deps: ImportJobDeps,
  jobId: string,
  step: Step,
  error: unknown,
): { nextRunAt: number | null } {
  const { sqlite } = deps;
  const row = latestRow(sqlite);
  if (!row || row.id !== jobId || !ACTIVE_STATUSES.includes(row.status))
    return { nextRunAt: pendingAlarmAt(sqlite, nowOf(deps)) };
  const now = nowOf(deps);
  const iso = new Date(now).toISOString();
  const message = errorMessage(error);
  const errors = parseJson<JobError[]>(row.errors_json, []);
  errors.push({ at: iso, step: step.label, message });
  const attempts = row.attempts + 1;
  const retryable = error instanceof FreshBooksApiError && error.retryable;
  if (retryable && attempts < MAX_ATTEMPTS) {
    const wait = Math.max(
      (error as FreshBooksApiError).retryAfterMs ?? 0,
      attempts > 1 ? backoffMs(attempts) : 0,
    );
    const nextRunAt = now + wait;
    sqlite
      .prepare(
        "UPDATE freshbooks_import_jobs SET status = 'waiting', attempts = ?, next_run_at = ?, last_error = ?, errors_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        attempts,
        nextRunAt,
        message,
        JSON.stringify(errors.slice(-MAX_STORED_ERRORS)),
        iso,
        jobId,
      );
    return { nextRunAt };
  }
  if (
    !(error instanceof FreshBooksApiError) &&
    !(error instanceof ImportJobError) &&
    !(error instanceof CredentialsUnavailableError)
  ) {
    console.error("FreshBooks import step failed", error);
  }
  sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = 'failed', attempts = ?, next_run_at = NULL, last_error = ?, errors_json = ?, updated_at = ?, finished_at = ? WHERE id = ?",
    )
    .run(attempts, message, JSON.stringify(errors.slice(-MAX_STORED_ERRORS)), iso, iso, jobId);
  return { nextRunAt: null };
}

function setStatus(deps: ImportJobDeps, jobId: string, status: JobStatus) {
  deps.sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running', 'waiting')",
    )
    .run(status, new Date(nowOf(deps)).toISOString(), jobId);
}

function runOnCompleted(deps: ImportJobDeps) {
  try {
    deps.onCompleted?.();
  } catch (error) {
    console.error("FreshBooks import: post-import step failed", error);
  }
}

function finish(deps: ImportJobDeps, jobId: string, status: JobStatus) {
  const iso = new Date(nowOf(deps)).toISOString();
  deps.sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = ?, next_run_at = NULL, finished_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(status, iso, iso, jobId);
}

/** The logo URL FreshBooks keeps in invoice presentation settings, from the imported invoices. */
function findImportedLogoSrc(sqlite: SqliteDatabase): string | null {
  const row = sqlite
    .prepare(
      `SELECT json_extract(raw_json, '$.presentation.image_logo_src') AS src FROM source_records
       WHERE endpoint_id = 'invoices' AND json_extract(raw_json, '$.presentation.image_logo_src') IS NOT NULL
         AND json_extract(raw_json, '$.presentation.image_logo_src') != ''
       LIMIT 1`,
    )
    .get() as { src: string } | undefined;
  return row?.src ?? null;
}

function logoJwt(rawJson: string | null): string | null {
  const raw = parseJson<Record<string, unknown> | null>(rawJson, null);
  const src = isRecord(raw) ? stringOrNull(raw.image_logo_src) : null;
  return src?.trim().split("/").pop() || null;
}

/** Ids come from FreshBooks; keep them to a filename-safe alphabet so a key can never leave blobs/. */
function safeKeyPart(id: string): string {
  return id.replaceAll(/[^A-Za-z0-9_-]/g, "_");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.slice(0, 300);
}
