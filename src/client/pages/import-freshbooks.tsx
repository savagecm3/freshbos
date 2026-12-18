/**
 * Settings → Import from FreshBooks (`/settings/import`). Owners and admins only.
 *
 * 1. The user creates their own FreshBooks app and registers the redirect URI shown here.
 * 2. They enter its Client ID and Secret and connect (OAuth redirect to FreshBooks and back).
 * 3. They pick the business to import (when the FreshBooks login has several).
 * 4. They start the import, which runs in the background; this page polls its progress.
 *
 * API: /api/import/freshbooks/* (src/server/ops/freshbooks-import.ts). Secrets are never sent back.
 */
import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Copy, ExternalLink } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { ApiError, apiGet, apiSend, errorMessage } from "../lib/api";
import { IMPORT_GUIDE_URL } from "../lib/docs-links";
import { Loading } from "../components/ui";
import { useToast } from "../components/toast";

type Business = {
  businessId: string;
  businessUuid: string | null;
  accountId: string | null;
  name: string;
  role: string | null;
  baseCurrency: string | null;
};

type ResourceProgress = {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "skipped";
  pages: number;
  totalPages: number | null;
  fetched: number;
  imported: number;
  skipped: number;
  conflicts?: number;
  error?: string;
};

type Job = {
  id: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
  mode: "merge" | "refresh";
  business: { id: string; name: string | null };
  step: { index: number; total: number; id: string | null; label: string | null; page: number };
  progress: {
    resources: ResourceProgress[];
    files: { total: number | null; downloaded: number; failed: number };
  };
  totals: { fetched: number; imported: number; skipped: number };
  errors: Array<{ at: string; step: string; message: string }>;
  lastError: string | null;
  attempts: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

type ImportStatus = {
  redirectUri: string;
  redirectUriIsHttps: boolean;
  encryption: { enabled: boolean; required: boolean; canStore: boolean };
  docs: { developerApps: string; authentication: string };
  connection: {
    clientId: string;
    clientSecretSet: boolean;
    redirectUri: string;
    connected: boolean;
    connectedAt: string | null;
    tokenExpiresAt: string | null;
    businesses: Business[];
    selectedBusinessId: string | null;
  } | null;
  job: Job | null;
};

const STATUS_KEY = ["freshbooks-import"] as const;
const ACTIVE = new Set<Job["status"]>(["queued", "running", "waiting"]);

const JOB_STATUS_LABEL: Record<Job["status"], { label: string; color: string }> = {
  queued: { label: "Starting", color: "blue" },
  running: { label: "Importing", color: "blue" },
  waiting: { label: "Waiting for FreshBooks", color: "amber" },
  completed: { label: "Finished", color: "green" },
  failed: { label: "Stopped", color: "red" },
  cancelled: { label: "Cancelled", color: "gray" },
};

const RESOURCE_STATUS_LABEL: Record<ResourceProgress["status"], string> = {
  pending: "Waiting",
  running: "Importing",
  done: "Done",
  skipped: "Skipped",
};

/** This app's own address (e.g. http://localhost:5216), for the tunnel example: the dev port varies. */
function localOrigin(): string {
  return typeof window === "undefined" ? "http://localhost:5173" : window.location.origin;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** `?connected=1` / `?error=...` set by the OAuth callback. Read once, then removed from the URL. */
function useCallbackOutcome(): { connected: boolean; error: string | null } {
  const [outcome] = useState(() => {
    if (typeof window === "undefined") return { connected: false, error: null };
    const params = new URLSearchParams(window.location.search);
    return { connected: params.get("connected") === "1", error: params.get("error") };
  });
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.search)
      window.history.replaceState(null, "", window.location.pathname);
  }, []);
  return outcome;
}

function Section({
  step,
  title,
  done,
  children,
}: {
  step: number;
  title: string;
  done?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className="card pad"
      style={{ display: "grid", gap: 12 }}
      aria-labelledby={`import-step-${step}`}
    >
      <h2
        id={`import-step-${step}`}
        style={{ margin: 0, fontSize: 17, display: "flex", alignItems: "center", gap: 10 }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 26,
            height: 26,
            borderRadius: "50%",
            display: "inline-grid",
            placeItems: "center",
            fontSize: 13,
            background: done ? "var(--green, #16a34a)" : "var(--accent-soft)",
            color: done ? "#fff" : "var(--accent)",
          }}
        >
          {done ? <Check size={14} /> : step}
        </span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <input
        className="input"
        readOnly
        value={value}
        aria-label="Redirect URI"
        style={{ flex: 1, fontFamily: "var(--font-mono, monospace)", fontSize: 13 }}
        onFocus={(e) => e.currentTarget.select()}
      />
      <button
        type="button"
        className="btn"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            setCopied(false);
          }
        }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function ImportFreshBooksPage() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const outcome = useCallbackOutcome();
  const { data, error, isLoading } = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => apiGet<ImportStatus>("/api/import/freshbooks"),
    refetchInterval: (query) =>
      query.state.data?.job && ACTIVE.has(query.state.data.job.status) ? 2000 : false,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const run = async <T,>(
    key: string,
    fn: () => Promise<T>,
    success?: string,
  ): Promise<T | undefined> => {
    setBusy(key);
    setActionError(null);
    try {
      const result = await fn();
      await queryClient.invalidateQueries({ queryKey: STATUS_KEY });
      if (success) toast(success, "success");
      return result;
    } catch (err) {
      setActionError(errorMessage(err));
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <div style={{ marginBottom: 20 }}>
      <Link
        to="/settings"
        className="link-btn"
        style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 13 }}
      >
        <ArrowLeft size={14} /> Settings
      </Link>
      <h1 style={{ fontSize: 26, margin: "8px 0 4px" }}>Import from FreshBooks</h1>
      <p className="muted" style={{ margin: 0 }}>
        Copy your clients, invoices, estimates, payments, expenses (with receipts), projects, time
        and more from FreshBooks into {APP_NAME}. Nothing is changed in FreshBooks.{" "}
        <a href={IMPORT_GUIDE_URL} target="_blank" rel="noreferrer">
          Read the import guide <ExternalLink size={12} />
        </a>
      </p>
    </div>
  );

  if (isLoading)
    return (
      <div style={{ maxWidth: 880, margin: "0 auto" }}>
        {header}
        <Loading />
      </div>
    );
  if (error || !data) {
    const forbidden = error instanceof ApiError && error.status === 403;
    return (
      <div style={{ maxWidth: 880, margin: "0 auto" }}>
        {header}
        <div className="notice warn" role="alert">
          {forbidden
            ? "Only owners and admins can import from FreshBooks."
            : `Couldn't load the import status: ${errorMessage(error)}`}
        </div>
      </div>
    );
  }

  const { connection, job, encryption } = data;
  const connected = Boolean(connection?.connected);
  const selected =
    connection?.businesses.find((b) => b.businessId === connection.selectedBusinessId) ?? null;
  const jobActive = Boolean(job && ACTIVE.has(job.status));

  return (
    <div style={{ maxWidth: 880, margin: "0 auto", display: "grid", gap: 18, paddingBottom: 48 }}>
      {header}

      {outcome.connected && connected ? (
        <div className="notice" role="status">
          FreshBooks is connected.{" "}
          {selected ? "You can start the import below." : "Choose the business to import below."}
        </div>
      ) : null}
      {outcome.error ? (
        <div className="notice warn" role="alert">
          Connecting FreshBooks failed: {outcome.error}
        </div>
      ) : null}
      {actionError ? (
        <div className="notice warn" role="alert">
          {actionError}
        </div>
      ) : null}

      <Section step={1} title="Create a FreshBooks app" done={Boolean(connection)}>
        <p style={{ margin: 0 }}>
          FreshBooks only lets apps it knows read your data, so the import uses an app that{" "}
          <strong>you</strong> create in your own FreshBooks account. It takes a minute:
        </p>
        <ol style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 6 }}>
          <li>
            Open the{" "}
            <a href={data.docs.developerApps} target="_blank" rel="noreferrer">
              FreshBooks developer page <ExternalLink size={12} />
            </a>{" "}
            and create an app (any name, for example "{APP_NAME} import").
          </li>
          <li>
            Add this <strong>redirect URI</strong> to the app, exactly as shown:
            <div style={{ marginTop: 6 }}>
              <CopyField value={data.redirectUri} />
            </div>
          </li>
          <li>Copy the app's Client ID and Client Secret into the form below.</li>
        </ol>
        {!data.redirectUriIsHttps ? (
          <div className="notice warn">
            FreshBooks only accepts <strong>https</strong> redirect URIs, and this one is http. When
            you run {APP_NAME} locally, open it through an https tunnel (for example{" "}
            <code>cloudflared tunnel --url {localOrigin()}</code>) and use the tunnel's address, or
            set <code>APP_URL</code> to your https address.
          </div>
        ) : null}
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          More detail in FreshBooks'{" "}
          <a href={data.docs.authentication} target="_blank" rel="noreferrer">
            authentication docs <ExternalLink size={12} />
          </a>
          .
        </p>
      </Section>

      <Section step={2} title="Connect FreshBooks" done={connected}>
        {!encryption.canStore ? (
          <div className="notice warn" role="alert">
            Set the <code>SETTINGS_ENCRYPTION_KEY</code> secret first (
            <code>
              pnpm exec cf workers secrets update SETTINGS_ENCRYPTION_KEY --type secret_text
            </code>
            , 32+ characters). {APP_NAME} stores the FreshBooks client secret and tokens only
            encrypted.
          </div>
        ) : !encryption.enabled ? (
          <div className="notice warn">
            <code>SETTINGS_ENCRYPTION_KEY</code> is not set, so in this development install the
            FreshBooks secret and tokens are stored unencrypted. A production install refuses to
            store them without the key.
          </div>
        ) : null}
        <ConnectForm
          key={connection?.clientId ?? "new"}
          connection={connection}
          encrypted={encryption.enabled}
          disabled={!encryption.canStore || jobActive || busy !== null}
          busy={busy === "connect"}
          onConnect={(clientId, clientSecret) =>
            run("connect", async () => {
              const res = await apiSend<{ authorizeUrl: string }>(
                "/api/import/freshbooks/connect",
                "POST",
                {
                  clientId,
                  ...(clientSecret ? { clientSecret } : {}),
                },
              );
              window.location.assign(res.authorizeUrl);
              return res;
            })
          }
        />
        {connection ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
              fontSize: 13,
            }}
          >
            <span className="muted">
              {connected
                ? `Connected ${formatDateTime(connection.connectedAt)}. ${APP_NAME} keeps a read-only token until you disconnect.`
                : "Not connected yet."}
            </span>
            <button
              type="button"
              className="btn sm"
              disabled={busy !== null}
              onClick={() => {
                if (
                  !window.confirm(
                    `Disconnect FreshBooks? ${APP_NAME} deletes the stored client secret and tokens. Imported records stay.`,
                  )
                )
                  return;
                void run(
                  "disconnect",
                  () => apiSend("/api/import/freshbooks/disconnect", "POST"),
                  "FreshBooks disconnected",
                );
              }}
            >
              Disconnect
            </button>
          </div>
        ) : null}
      </Section>

      <Section step={3} title="Choose the business" done={Boolean(selected)}>
        {!connected ? (
          <p className="muted" style={{ margin: 0 }}>
            After you connect, {APP_NAME} looks up the businesses your FreshBooks login can access.
          </p>
        ) : connection!.businesses.length === 0 ? (
          <div className="notice warn">This FreshBooks login has no businesses to import.</div>
        ) : (
          <div
            role="radiogroup"
            aria-label="FreshBooks business"
            style={{ display: "grid", gap: 8 }}
          >
            {connection!.businesses.map((b) => {
              const checked = b.businessId === connection!.selectedBusinessId;
              return (
                <label
                  key={b.businessId}
                  style={{
                    display: "flex",
                    gap: 12,
                    alignItems: "flex-start",
                    padding: "10px 12px",
                    border: `1px solid ${checked ? "var(--accent)" : "var(--border, #d5dbe1)"}`,
                    borderRadius: 8,
                    cursor: jobActive ? "default" : "pointer",
                  }}
                >
                  <input
                    type="radio"
                    name="freshbooks-business"
                    checked={checked}
                    disabled={jobActive || busy !== null}
                    onChange={() =>
                      void run("business", () =>
                        apiSend("/api/import/freshbooks/business", "POST", {
                          businessId: b.businessId,
                        }),
                      )
                    }
                    style={{ marginTop: 3 }}
                  />
                  <span style={{ display: "grid", gap: 2 }}>
                    <strong>{b.name}</strong>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      Account ID {b.accountId ?? "unknown"} · Business ID {b.businessId}
                      {b.businessUuid ? ` · UUID ${b.businessUuid}` : ""}
                      {b.baseCurrency ? ` · ${b.baseCurrency}` : ""}
                      {b.role ? ` · your role: ${b.role}` : ""}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </Section>

      <Section step={4} title="Import" done={job?.status === "completed" && !jobActive}>
        <ImportControls
          canStart={connected && Boolean(selected) && !jobActive}
          selectedName={selected?.name ?? null}
          job={job}
          busy={busy}
          onStart={(mode) =>
            run(
              "start",
              () => apiSend("/api/import/freshbooks/start", "POST", { mode }),
              "Import started",
            )
          }
          onCancel={() =>
            run(
              "cancel",
              () => apiSend("/api/import/freshbooks/cancel", "POST"),
              "Import cancelled",
            )
          }
          onRetry={() =>
            run("retry", () => apiSend("/api/import/freshbooks/retry", "POST"), "Import resumed")
          }
        />
        {job ? <JobProgressView job={job} /> : null}
      </Section>
    </div>
  );
}

function ConnectForm({
  connection,
  encrypted,
  disabled,
  busy,
  onConnect,
}: {
  connection: ImportStatus["connection"];
  /** Whether SETTINGS_ENCRYPTION_KEY is set, so the secret really is stored encrypted. */
  encrypted: boolean;
  disabled: boolean;
  busy: boolean;
  onConnect: (clientId: string, clientSecret: string) => void;
}) {
  const [clientId, setClientId] = useState(connection?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const secretSaved = Boolean(
    connection?.clientSecretSet && clientId.trim() === connection.clientId,
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConnect(clientId.trim(), clientSecret.trim());
  };
  return (
    <form onSubmit={submit} className="form-grid" autoComplete="off">
      <div className="field">
        <label htmlFor="fb-client-id" className="req">
          Client ID
        </label>
        <input
          id="fb-client-id"
          className="input"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          required
          spellCheck={false}
        />
      </div>
      <div className="field">
        <label htmlFor="fb-client-secret" className={secretSaved ? "" : "req"}>
          Client Secret
        </label>
        <input
          id="fb-client-secret"
          className="input"
          type="password"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          required={!secretSaved}
          placeholder={secretSaved ? "Saved. Leave empty to keep it" : ""}
          autoComplete="new-password"
          spellCheck={false}
        />
        <span className="field-hint">
          {encrypted ? "Stored encrypted. It is never shown again." : "It is never shown again."}
        </span>
      </div>
      <div className="full" style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <button
          type="submit"
          className="btn primary"
          disabled={disabled || !clientId.trim() || (!secretSaved && !clientSecret.trim())}
        >
          {busy
            ? "Opening FreshBooks…"
            : connection?.connected
              ? "Reconnect FreshBooks"
              : "Connect FreshBooks"}
        </button>
        <span className="muted" style={{ fontSize: 13 }}>
          You'll sign in to FreshBooks and approve read-only access, then come back here.
        </span>
      </div>
    </form>
  );
}

function ImportControls({
  canStart,
  selectedName,
  job,
  busy,
  onStart,
  onCancel,
  onRetry,
}: {
  canStart: boolean;
  selectedName: string | null;
  job: Job | null;
  busy: string | null;
  onStart: (mode: "merge" | "refresh") => void;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const [overwrite, setOverwrite] = useState(false);
  const active = Boolean(job && ACTIVE.has(job.status));
  const resumable = job && (job.status === "failed" || job.status === "cancelled");
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {!active ? (
        <>
          <p style={{ margin: 0 }}>
            {selectedName ? (
              <>
                Imports <strong>{selectedName}</strong> in the background. You can leave this page;
                come back any time to see progress.
              </>
            ) : (
              "Connect FreshBooks and choose a business first."
            )}{" "}
            Running it again later picks up new records and never deletes anything you created in{" "}
            {APP_NAME}.
          </p>
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13.5 }}>
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(e) => setOverwrite(e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>
              Overwrite records imported earlier with FreshBooks' current copy
              <span className="muted">
                {" "}
                (otherwise records you already imported, and any edits you made to them, are kept)
              </span>
            </span>
          </label>
        </>
      ) : null}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        {active ? (
          <button type="button" className="btn" disabled={busy !== null} onClick={onCancel}>
            {busy === "cancel" ? "Cancelling…" : "Cancel import"}
          </button>
        ) : (
          <>
            {resumable ? (
              <button
                type="button"
                className="btn primary"
                disabled={busy !== null}
                onClick={onRetry}
              >
                {busy === "retry" ? "Resuming…" : "Retry from where it stopped"}
              </button>
            ) : null}
            <button
              type="button"
              className={resumable ? "btn" : "btn primary"}
              disabled={!canStart || busy !== null}
              onClick={() => onStart(overwrite ? "refresh" : "merge")}
            >
              {busy === "start" ? "Starting…" : job ? "Start a new import" : "Start import"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function JobProgressView({ job }: { job: Job }) {
  const status = JOB_STATUS_LABEL[job.status];
  const percent =
    job.status === "completed"
      ? 100
      : Math.round((Math.min(job.step.index, job.step.total) / job.step.total) * 100);
  const files = job.progress.files;
  const conflicts = job.progress.resources.reduce((n, r) => n + (r.conflicts ?? 0), 0);
  const shown = job.progress.resources.filter(
    (r) => r.fetched > 0 || r.status !== "pending" || r.id === job.step.id,
  );
  return (
    <div
      style={{
        display: "grid",
        gap: 12,
        borderTop: "1px solid var(--border, #e2e7ed)",
        paddingTop: 14,
      }}
    >
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <span className={`badge ${status.color}`}>{status.label}</span>
        <span style={{ fontSize: 13.5 }}>
          {job.business.name ?? `Business ${job.business.id}`} ·{" "}
          {job.mode === "refresh" ? "overwrite mode" : "keep existing records"} · started{" "}
          {formatDateTime(job.createdAt)}
          {job.finishedAt ? ` · ended ${formatDateTime(job.finishedAt)}` : ""}
        </span>
      </div>

      <div>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Import progress"
          style={{
            height: 8,
            borderRadius: 4,
            background: "var(--surface-2, #eef1f5)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              width: `${percent}%`,
              height: "100%",
              background: job.status === "failed" ? "var(--red, #dc2626)" : "var(--accent)",
              transition: "width 0.3s",
            }}
          />
        </div>
        <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>
          {ACTIVE.has(job.status) && job.step.label
            ? `Step ${job.step.index + 1} of ${job.step.total}: ${job.step.label}${job.step.page > 1 ? `, page ${job.step.page}` : ""}`
            : `${job.totals.imported} records imported, ${job.totals.skipped} already imported and left unchanged.`}
        </div>
        {job.status === "waiting" && job.nextRunAt ? (
          <div className="muted" style={{ fontSize: 13 }}>
            FreshBooks asked {APP_NAME} to slow down or did not answer. Trying again at{" "}
            {formatDateTime(job.nextRunAt)}.
          </div>
        ) : null}
        {job.status === "failed" && job.lastError ? (
          <div className="notice warn" style={{ marginTop: 8 }} role="alert">
            {job.lastError}
          </div>
        ) : null}
        {conflicts > 0 ? (
          <div className="notice warn" style={{ marginTop: 8 }}>
            {conflicts} FreshBooks record{conflicts === 1 ? " was" : "s were"} not imported because
            records you created in {APP_NAME} use the same ID. Your records were kept. See the
            messages below.
          </div>
        ) : null}
      </div>

      <div className="table-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>Resource</th>
              <th>Status</th>
              <th style={{ textAlign: "right" }}>Pages</th>
              <th style={{ textAlign: "right" }}>From FreshBooks</th>
              <th style={{ textAlign: "right" }}>Imported</th>
              <th style={{ textAlign: "right" }}>Unchanged</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td>{r.label}</td>
                <td title={r.error}>
                  {r.id === job.step.id && ACTIVE.has(job.status)
                    ? "Importing"
                    : RESOURCE_STATUS_LABEL[r.status]}
                </td>
                <td style={{ textAlign: "right" }}>
                  {r.totalPages ? `${r.pages} / ${r.totalPages}` : r.pages || ""}
                </td>
                <td style={{ textAlign: "right" }}>{r.fetched}</td>
                <td style={{ textAlign: "right" }}>{r.imported}</td>
                <td style={{ textAlign: "right" }}>{r.skipped}</td>
              </tr>
            ))}
            {files.total !== null || files.downloaded > 0 ? (
              <tr>
                <td>Receipts and logo</td>
                <td>
                  {job.step.id === "files" && ACTIVE.has(job.status)
                    ? "Downloading"
                    : files.total !== null
                      ? "Done"
                      : "Waiting"}
                </td>
                <td />
                <td style={{ textAlign: "right" }}>{files.total ?? ""}</td>
                <td style={{ textAlign: "right" }}>{files.downloaded}</td>
                <td style={{ textAlign: "right" }}>
                  {files.failed ? `${files.failed} failed` : ""}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {job.errors.length ? (
        <details>
          <summary style={{ cursor: "pointer", fontSize: 13.5 }}>
            {job.errors.length} message{job.errors.length === 1 ? "" : "s"} (skipped resources,
            retries, failed downloads)
          </summary>
          <ul
            style={{ margin: "8px 0 0", paddingLeft: 18, display: "grid", gap: 4, fontSize: 12.5 }}
          >
            {job.errors
              .slice()
              .reverse()
              .map((e, i) => (
                <li key={`${e.at}-${i}`}>
                  <span className="muted">
                    {formatDateTime(e.at)} · {e.step}:
                  </span>{" "}
                  {e.message}
                </li>
              ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
