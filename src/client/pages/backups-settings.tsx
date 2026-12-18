/**
 * Settings → Backups (`/settings/backups`), for the owner only.
 *
 * - Restore points: Cloudflare point-in-time recovery bookmarks saved before each update and
 *   before a backup is restored. Restore one, or undo the last restore.
 * - Download backup: the whole database as database.sql (the same file as `pnpm run backup`).
 * - Restore from backup: upload a database.sql; it replaces every record.
 *
 * Each asks for the owner's password again (and the two-factor code when it's on). Server:
 * src/server/ops/backups.ts. Files in R2 aren't in the backup file (docs/deploy-cloudflare.md).
 */
import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Download, History, RotateCcw, Upload } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { parseBackupSql, restoreBackup } from "../../scripts/lib/backup-file";
import { ApiError, apiGet, apiSend, errorMessage } from "../lib/api";
import { Loading } from "../components/ui";
import { Modal } from "../components/form-bits";
import { useToast } from "../components/toast";
import { useSession } from "../lib/session";

type RestorePoint = {
  id: number;
  kind: "update" | "before_restore" | "undo";
  schemaFrom: number | null;
  schemaTo: number | null;
  appVersion: string | null;
  note: string | null;
  createdAt: string;
  restorable: boolean;
};

type BackupsStatus = {
  pitrAvailable: boolean;
  restorePoints: RestorePoint[];
  undoPointId: number | null;
  twoFactorRequired: boolean;
  appVersion: string;
  docsUrl: string;
};

const STATUS_KEY = ["backups-status"] as const;

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

function describePoint(p: RestorePoint): string {
  if (p.kind === "update")
    return `Before an update${p.schemaFrom !== null && p.schemaTo !== null ? ` (database version ${p.schemaFrom} → ${p.schemaTo})` : ""}`;
  if (p.kind === "before_restore") return "Before a backup file was restored";
  return p.note ?? "Before a restore (undo)";
}

/** What the confirmation dialog is for. */
type Pending =
  | { kind: "restorePoint"; point: RestorePoint; undo: boolean }
  | { kind: "download" }
  | { kind: "upload"; file: File };

export function BackupsSettingsPage() {
  const session = useSession();
  const isOwner = session.state?.permissions.role === "owner";
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => apiGet<BackupsStatus>("/api/backups"),
    enabled: isOwner,
  });
  const [pending, setPending] = useState<Pending | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  if (!isOwner) {
    return (
      <div className="card pad" style={{ maxWidth: 720 }}>
        Only the account owner can back up and restore {APP_NAME}.
      </div>
    );
  }
  if (isLoading) return <Loading />;

  const undoPoint = data?.restorePoints.find((p) => p.id === data.undoPointId) ?? null;
  const docsUrl = data?.docsUrl;

  return (
    <div
      style={{
        maxWidth: 820,
        minWidth: 0,
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gap: 20,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <Link
          to="/settings"
          className="btn btn-secondary"
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <ArrowLeft size={14} /> Settings
        </Link>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: 22 }}>Backups</h1>
          <p className="muted" style={{ margin: "2px 0 0", fontSize: 13.5 }}>
            Restore points, and a copy of your whole database to keep somewhere safe.
          </p>
        </div>
      </div>

      {error ? (
        <div className="notice warn" role="alert">
          {errorMessage(error, "Couldn't load backups.")}
        </div>
      ) : null}

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <History size={16} /> Restore points
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          {APP_NAME} saves a restore point before every update that changes the database, and before
          a backup file is restored. Cloudflare keeps them for 30 days. Restoring one puts the whole
          database back the way it was then; anything entered since is lost, so download a backup
          first if you need it. If you're going back to before an update, roll the Worker back to
          the matching version first (Cloudflare dashboard → your Worker → Deployments), or the
          update runs again.
        </p>
        {data && !data.pitrAvailable ? (
          <div className="notice warn">
            Restore points need Cloudflare's point-in-time recovery. It isn't available in local
            development.
          </div>
        ) : null}
        {undoPoint ? (
          <div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setPending({ kind: "restorePoint", point: undoPoint, undo: true })}
            >
              <RotateCcw size={14} /> Undo the last restore
            </button>
          </div>
        ) : null}
        {data && data.restorePoints.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            No restore points yet.
          </p>
        ) : null}
        <div style={{ display: "grid", gap: 8 }}>
          {data?.restorePoints.map((p) => (
            <div
              key={p.id}
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                padding: "10px 12px",
                border: "1px solid var(--border, #d8dee4)",
                borderRadius: 8,
              }}
            >
              <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                <strong>{formatWhen(p.createdAt)}</strong>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {describePoint(p)}
                  {p.appVersion ? ` · ${APP_NAME} ${p.appVersion}` : ""}
                  {p.restorable ? "" : " · Expired (older than 30 days)"}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!p.restorable || !data.pitrAvailable}
                onClick={() => setPending({ kind: "restorePoint", point: p, undo: false })}
              >
                Restore
              </button>
            </div>
          ))}
        </div>
      </section>

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Download size={16} /> Download backup
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Your whole database as one file (<code>database.sql</code>), the same as{" "}
          <code>pnpm run backup</code> makes. It holds password hashes, bank connection credentials
          and the secrets saved in Settings: keep it somewhere private.
        </p>
        <R2Note docsUrl={docsUrl} />
        <div>
          <button
            type="button"
            className="btn primary"
            onClick={() => setPending({ kind: "download" })}
          >
            <Download size={14} /> Download backup
          </button>
        </div>
      </section>

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Upload size={16} /> Restore from backup
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Replaces <strong>every</strong> record in {APP_NAME} with the backup's, and signs everyone
          out. A restore point is saved first, so you can undo it above. The backup must come from
          this version of {APP_NAME} or an older one.
        </p>
        <R2Note docsUrl={docsUrl} />
        <input
          ref={fileRef}
          type="file"
          accept=".sql,application/sql,text/plain"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) setPending({ kind: "upload", file });
          }}
        />
        <div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => fileRef.current?.click()}
          >
            <Upload size={14} /> Choose a backup file…
          </button>
        </div>
      </section>

      {pending ? (
        <ConfirmDialog
          pending={pending}
          twoFactorRequired={data?.twoFactorRequired ?? false}
          onClose={() => setPending(null)}
          onDone={() => {
            setPending(null);
            void refetch();
          }}
        />
      ) : null}
    </div>
  );
}

function R2Note({ docsUrl }: { docsUrl: string | undefined }) {
  return (
    <p style={{ margin: 0, fontSize: 13, color: "#8a4b00" }}>
      Uploaded files kept in your R2 bucket (receipts, attachments, logos) aren't in this file.{" "}
      {docsUrl ? (
        <a href={docsUrl} target="_blank" rel="noopener noreferrer">
          How to back them up
        </a>
      ) : null}
    </p>
  );
}

/** Asks for the password (and two-factor code), then does what `pending` says. */
function ConfirmDialog({
  pending,
  twoFactorRequired,
  onClose,
  onDone,
}: {
  pending: Pending;
  twoFactorRequired: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(twoFactorRequired);
  const [understood, setUnderstood] = useState(pending.kind === "download");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const auth = () => ({ password, ...(needsCode && code ? { code: code.trim() } : {}) });

  const title =
    pending.kind === "download"
      ? "Download backup"
      : pending.kind === "upload"
        ? "Restore from backup"
        : pending.undo
          ? "Undo the last restore"
          : "Restore the database";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (pending.kind === "restorePoint") {
        await apiSend("/api/backups/restore-points/restore", "POST", {
          id: pending.point.id,
          ...auth(),
        });
        toast("Restored. Reloading…", "success");
        window.setTimeout(() => window.location.reload(), 1500);
        return;
      }
      const { grant } = await apiSend<{ grant: string }>("/api/backups/authorize", "POST", {
        purpose: pending.kind === "download" ? "download" : "restore",
        ...auth(),
      });
      if (pending.kind === "download") {
        // A plain navigation: the browser streams the file to disk.
        window.location.href = `/api/backups/download?grant=${encodeURIComponent(grant)}`;
        toast("Your backup is downloading.", "success");
        onDone();
        return;
      }
      setProgress("Reading the file…");
      const parsed = parseBackupSql(await pending.file.text());
      const result = await restoreBackup(
        parsed,
        (body) => apiSend("/api/backups/restore", "POST", { grant, restore: body }),
        (rows, total) => setProgress(`Uploading… ${rows} of ${total} rows`),
      );
      toast(`Restored ${result.rows} rows. Sign in again.`, "success");
      window.setTimeout(() => window.location.assign("/"), 1500);
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err, "That didn't work."));
      setProgress(null);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={title}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="backup-confirm"
            className="btn primary"
            disabled={busy || !password || !understood || (needsCode && !code.trim())}
          >
            {busy ? "Working…" : title}
          </button>
        </>
      }
    >
      <form
        id="backup-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        {pending.kind === "restorePoint" ? (
          <p style={{ margin: 0, color: "#8a4b00" }}>
            The whole database goes back to {formatWhen(pending.point.createdAt)}. Everything
            entered since is lost{pending.undo ? "" : " (you can undo this restore afterwards)"}.{" "}
            {APP_NAME} restarts; you may need to sign in again.
            {pending.point.kind === "update"
              ? " Roll the Worker back to the version before the update first, or the update runs again."
              : ""}
          </p>
        ) : null}
        {pending.kind === "upload" ? (
          <p style={{ margin: 0, color: "#b91c1c" }}>
            Every record in {APP_NAME} is replaced with the contents of{" "}
            <strong>{pending.file.name}</strong>, and everyone is signed out. A restore point is
            saved first.
          </p>
        ) : null}
        {pending.kind !== "download" ? (
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <input
              type="checkbox"
              checked={understood}
              onChange={(e) => setUnderstood(e.target.checked)}
            />
            <span>I understand this replaces the data in {APP_NAME}.</span>
          </label>
        ) : null}
        <label style={{ display: "grid", gap: 4 }}>
          <span>Your password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}
        {progress ? (
          <p className="muted" style={{ margin: 0 }}>
            {progress}
          </p>
        ) : null}
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
