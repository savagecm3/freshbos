/**
 * Two-factor authentication in "Your account": turn it on with an authenticator app (TOTP) and
 * backup codes, make new backup codes, or turn it off. Uses Better Auth's two-factor endpoints
 * (/api/auth/two-factor/*); each change asks for the account password.
 */
import { useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useToast } from "./toast";

type SessionInfo = { user?: { twoFactorEnabled?: boolean | null } } | null;

const STATUS_KEY = ["two-factor-status"] as const;

/** The base32 secret from an otpauth:// URI, in groups of four for typing. */
function secretOf(totpURI: string): string {
  try {
    const secret = new URL(totpURI).searchParams.get("secret") ?? "";
    return secret.replaceAll(/(.{4})/g, "$1 ").trim();
  } catch {
    return "";
  }
}

function BackupCodes({ codes }: { codes: string[] }) {
  return (
    <div className="notice" style={{ display: "grid", gap: 8 }}>
      <strong>Save your backup codes</strong>
      <span style={{ fontSize: 13 }}>
        Each one signs you in once if you lose your phone. They won't be shown again.
      </span>
      <code
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
          gap: 4,
          fontSize: 13,
        }}
      >
        {codes.map((code) => (
          <span key={code}>{code}</span>
        ))}
      </code>
    </div>
  );
}

export function TwoFactorSettings() {
  const toast = useToast();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => apiGet<SessionInfo>("/api/auth/get-session"),
  });
  const enabled = Boolean(status.data?.user?.twoFactorEnabled);

  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState<{ totpURI: string; backupCodes: string[] } | null>(null);
  const [code, setCode] = useState("");
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (task: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const start = (e: FormEvent) => {
    e.preventDefault();
    if (!password) return setError("Enter your password.");
    void run(async () => {
      const res = await apiSend<{ totpURI: string; backupCodes: string[] }>(
        "/api/auth/two-factor/enable",
        "POST",
        { password },
      );
      setPassword("");
      setSetup(res);
    });
  };

  const confirm = (e: FormEvent) => {
    e.preventDefault();
    const value = code.replaceAll(/\s/g, "");
    if (!value) return setError("Enter the 6-digit code from your app.");
    void run(async () => {
      await apiSend("/api/auth/two-factor/verify-totp", "POST", { code: value });
      setCode("");
      setNewCodes(setup?.backupCodes ?? null);
      setSetup(null);
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
      toast("Two-factor authentication is on", "success");
    });
  };

  const turnOff = (e: FormEvent) => {
    e.preventDefault();
    if (!password) return setError("Enter your password.");
    void run(async () => {
      await apiSend("/api/auth/two-factor/disable", "POST", { password });
      setPassword("");
      setNewCodes(null);
      await qc.invalidateQueries({ queryKey: STATUS_KEY });
      toast("Two-factor authentication is off", "success");
    });
  };

  const regenerate = () => {
    if (!password) return setError("Enter your password.");
    void run(async () => {
      const res = await apiSend<{ backupCodes: string[] }>(
        "/api/auth/two-factor/generate-backup-codes",
        "POST",
        { password },
      );
      setPassword("");
      setNewCodes(res.backupCodes);
    });
  };

  return (
    <div className="modal-body" style={{ borderTop: "1px solid var(--border)" }}>
      <h4 className="modal-section-title">Two-factor authentication</h4>
      {error ? (
        <div className="auth-error" role="alert">
          {error}
        </div>
      ) : null}
      {newCodes ? <BackupCodes codes={newCodes} /> : null}

      {setup ? (
        <form onSubmit={confirm} noValidate style={{ display: "grid", gap: 10 }}>
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            Add this account to your authenticator app (1Password, Google Authenticator, Authy…)
            with the key below, or <a href={setup.totpURI}>open it in the app</a> on this device.
            Then enter the code it shows.
          </p>
          <code style={{ fontSize: 15, letterSpacing: 1 }}>{secretOf(setup.totpURI)}</code>
          <div className="field">
            <label htmlFor="acct-2fa-code">Code</label>
            <input
              id="acct-2fa-code"
              className="input"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="btn" onClick={() => setSetup(null)} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "Checking…" : "Turn on"}
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={enabled ? turnOff : start} noValidate style={{ display: "grid", gap: 10 }}>
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            {enabled
              ? "On: signing in asks for a code from your authenticator app."
              : "Off. Turn it on to ask for a code from an authenticator app when you sign in."}
          </p>
          <div className="field">
            <label htmlFor="acct-2fa-password">Password</label>
            <input
              id="acct-2fa-password"
              type="password"
              className="input"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            {enabled ? (
              <button type="button" className="btn" onClick={regenerate} disabled={busy}>
                New backup codes
              </button>
            ) : null}
            <button type="submit" className="btn primary" disabled={busy || status.isLoading}>
              {enabled ? "Turn off" : "Set up"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
