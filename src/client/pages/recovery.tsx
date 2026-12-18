/**
 * /recovery: shown when the database couldn't start after an update (recovery mode,
 * src/server/backups/recovery.ts). It needs the SETUP_TOKEN secret, or the one-time code printed
 * in the Worker log, then shows the error and offers one thing: restore the database to the
 * restore point saved before the update. The Worker must be rolled back to the matching version
 * too (Cloudflare dashboard → Deployments).
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { apiGet, ApiError, errorMessage } from "../lib/api";
import { AuthLayout, FormError } from "./login";

type PublicStatus = { recovery: boolean; codeKind: "token" | "code" | null; docsUrl: string };

type Details = {
  ok: boolean;
  held: boolean;
  error: string;
  failedAt: string;
  appVersion: string;
  schemaFrom: number | null;
  schemaTo: number | null;
  /** False when start-up failed with the database up to date: not a failed update. */
  updateFailed: boolean;
  restorePoint: {
    id: number;
    createdAt: string;
    schemaFrom: number | null;
    schemaTo: number | null;
    restorable: boolean;
  } | null;
  pitrAvailable: boolean;
  docsUrl: string;
  message?: string;
};

async function post(body: Record<string, unknown>): Promise<Details> {
  const res = await fetch("/api/recovery", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Details & { error?: string };
  if (!res.ok) throw new ApiError(res.status, json.error ?? `Error ${res.status}`, json);
  return json;
}

export function RecoveryPage() {
  const [status, setStatus] = useState<PublicStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [details, setDetails] = useState<Details | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    apiGet<PublicStatus>("/api/recovery")
      .then(setStatus)
      .catch((err) => setLoadError(errorMessage(err, "Couldn't reach the server.")));
  }, []);

  const unlock = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setDetails(await post({ action: "status", code: code.trim() }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const act = async (action: "restore" | "retry") => {
    const question =
      action === "restore"
        ? "Restore the whole database to the restore point from before the update? Anything entered since the update started is lost."
        : "Try the update again? If it fails again you'll be back here.";
    if (!window.confirm(question)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await post({ action, code: code.trim() });
      setDone(result.message ?? "Done.");
      setDetails(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (loadError)
    return (
      <AuthLayout>
        <h1 className="auth-title">Recovery</h1>
        <FormError message={loadError} />
      </AuthLayout>
    );
  if (!status)
    return (
      <AuthLayout>
        <p className="muted">Loading…</p>
      </AuthLayout>
    );
  if (!status.recovery)
    return (
      <AuthLayout>
        <h1 className="auth-title">Nothing to recover</h1>
        <p className="auth-hint">
          {APP_NAME} is running normally. <a href="/">Go to {APP_NAME}</a>.
        </p>
      </AuthLayout>
    );

  if (!details)
    return (
      <AuthLayout>
        <form onSubmit={unlock} className="auth-form" noValidate>
          <h1 className="auth-title">{APP_NAME} couldn't start after an update</h1>
          <p className="auth-hint">
            The database couldn't be updated, so {APP_NAME} is in recovery mode. To see what went
            wrong and restore the database,{" "}
            {status.codeKind === "token" ? (
              <>
                enter the <code>SETUP_TOKEN</code> secret you set on the server.
              </>
            ) : (
              <>
                enter the one-time code printed in the Worker log (Cloudflare dashboard → your
                Worker → Logs, or <code>pnpm exec cf observability tail</code>).
              </>
            )}
          </p>
          <FormError message={error} />
          <div className="field">
            <label htmlFor="recovery-code">
              {status.codeKind === "token" ? "SETUP_TOKEN" : "One-time code"}
            </label>
            <input
              id="recovery-code"
              className="input"
              type="password"
              autoComplete="off"
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
          <button type="submit" className="btn primary auth-submit" disabled={busy || !code}>
            {busy ? "Checking…" : "Continue"}
          </button>
          <p className="auth-hint">
            <a href={status.docsUrl} target="_blank" rel="noopener noreferrer">
              What to do when an update fails
            </a>
          </p>
        </form>
      </AuthLayout>
    );

  const point = details.restorePoint;
  return (
    <AuthLayout wide>
      <div className="auth-form">
        <h1 className="auth-title">Recovery</h1>
        <FormError message={error} />
        {done ? (
          <div className="notice" role="status">
            {done}
          </div>
        ) : null}
        <p className="auth-hint" style={{ textAlign: "left" }}>
          {details.held
            ? `The database was restored to before the update. ${APP_NAME} ${details.appVersion} is held back from updating it again.`
            : !details.updateFailed
              ? `${APP_NAME} ${details.appVersion} couldn't start. This isn't a failed update: the database is up to date${details.schemaTo !== null ? ` (version ${details.schemaTo})` : ""}, so there's no restore point to go back to. The error:`
              : `${APP_NAME} ${details.appVersion} couldn't update the database${details.schemaFrom !== null && details.schemaTo !== null ? ` from version ${details.schemaFrom} to ${details.schemaTo}` : ""}:`}
        </p>
        {details.held ? null : (
          <pre
            style={{
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              fontSize: 12.5,
              background: "#f6f8fa",
              padding: 12,
              borderRadius: 6,
              margin: 0,
            }}
          >
            {details.error}
          </pre>
        )}

        {!details.held && !details.updateFailed ? (
          <>
            <h2 style={{ fontSize: 15, margin: "8px 0 0" }}>What to do</h2>
            <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13.5, lineHeight: 1.6 }}>
              <li>
                If this started after deploying a new version, roll the Worker back to the previous
                version: Cloudflare dashboard → Workers &amp; Pages → your Worker →{" "}
                <strong>Deployments</strong>. The database doesn't need restoring.
              </li>
              <li>
                Please{" "}
                <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
                  open an issue
                </a>{" "}
                with the error, without any of your data.
              </li>
            </ol>
          </>
        ) : (
          <>
            <h2 style={{ fontSize: 15, margin: "8px 0 0" }}>Go back to before the update</h2>
            <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13.5, lineHeight: 1.6 }}>
              <li>
                Restore the database to the restore point saved before the update.
                {point ? (
                  <>
                    {" "}
                    It was saved {new Date(point.createdAt).toLocaleString()}
                    {point.restorable ? "." : ", more than 30 days ago, so it can't be restored."}
                  </>
                ) : details.held ? (
                  " Done."
                ) : (
                  " This update saved no restore point, so there's nothing to restore here (restore points need Cloudflare's point-in-time recovery). An earlier update's restore point isn't offered: it would undo more than this update. Roll the Worker back, then restore a backup file in Settings → Backups if you need to."
                )}
              </li>
              <li>
                Roll the Worker back to the version before the update: Cloudflare dashboard →
                Workers &amp; Pages → your Worker → <strong>Deployments</strong>. Data and code have
                to match: the older version can't use the database as the update left it.
              </li>
            </ol>
            {!details.held && point?.restorable ? (
              <button
                type="button"
                className="btn primary auth-submit"
                disabled={busy || !details.pitrAvailable}
                onClick={() => act("restore")}
              >
                {busy ? "Restoring…" : "Restore the database to before the update"}
              </button>
            ) : null}
            {details.held ? (
              <button
                type="button"
                className="btn auth-submit"
                disabled={busy}
                onClick={() => act("retry")}
              >
                Try the update again instead
              </button>
            ) : null}
          </>
        )}
        <p className="auth-hint">
          <a href={details.docsUrl} target="_blank" rel="noopener noreferrer">
            Read the recovery steps in the docs
          </a>
        </p>
      </div>
    </AuthLayout>
  );
}
