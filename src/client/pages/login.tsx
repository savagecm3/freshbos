import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { LogoMark } from "../components/Logo";
import { apiSend, errorMessage } from "../lib/api";
import { passwordProblem, MIN_PASSWORD_LENGTH } from "../lib/session";

/** Centered card layout shared by the login, password-reset and onboarding screens. */
export function AuthLayout({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="auth-page">
      <div className={`auth-card${wide ? " wide" : ""}`}>
        <div className="auth-brand">
          <LogoMark size={36} />
          <span className="auth-brand-name">{APP_NAME}</span>
        </div>
        {children}
      </div>
      <div className="auth-footer">
        <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
          Feedback & bug reports
        </a>
      </div>
    </div>
  );
}

export function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="auth-error" role="alert">
      {message}
    </div>
  );
}

function readResetToken(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("reset");
}

/** Team invite links are reset links with `&invite=1`: the new member sets their first password. */
function isInviteLink(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("invite") === "1";
}

export function LoginScreen({ onAuthenticated }: { onAuthenticated: () => Promise<void> }) {
  const [mode, setMode] = useState<"login" | "forgot" | "reset">(() =>
    readResetToken() ? "reset" : "login",
  );
  return (
    <AuthLayout>
      {mode === "login" ? (
        <LoginForm onAuthenticated={onAuthenticated} onForgot={() => setMode("forgot")} />
      ) : null}
      {mode === "forgot" ? <ForgotPasswordForm onBack={() => setMode("login")} /> : null}
      {mode === "reset" ? (
        <ResetPasswordForm
          token={readResetToken() ?? ""}
          invite={isInviteLink()}
          onSignedIn={async () => {
            // The server signs the member in when they set their password: go straight into the app.
            window.history.replaceState(null, "", "/");
            await onAuthenticated();
          }}
          onDone={() => {
            window.history.replaceState(null, "", "/login");
            setMode("login");
          }}
        />
      ) : null}
    </AuthLayout>
  );
}

function LoginForm({
  onAuthenticated,
  onForgot,
}: {
  onAuthenticated: () => Promise<void>;
  onForgot: () => void;
}) {
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSecondFactor, setNeedsSecondFactor] = useState(false);

  if (needsSecondFactor) {
    return (
      <TwoFactorForm
        onAuthenticated={onAuthenticated}
        onBack={() => {
          setNeedsSecondFactor(false);
          setPassword("");
        }}
      />
    );
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!identifier.trim() || !password) {
      setError("Enter your email (or username) and password.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiSend<{ twoFactorRequired?: boolean }>("/api/auth/login", "POST", {
        identifier: identifier.trim(),
        password,
      });
      setPassword("");
      if (res.twoFactorRequired) {
        setNeedsSecondFactor(true);
        return;
      }
      await onAuthenticated();
    } catch (err) {
      setError(errorMessage(err, "Sign-in failed. Check your details and try again."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Sign in</h1>
      <FormError message={error} />
      <div className="field">
        <label htmlFor="login-identifier">Email or username</label>
        <input
          id="login-identifier"
          className="input"
          autoComplete="username"
          autoFocus
          placeholder="jane@example.com"
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
        />
      </div>
      <div className="field">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <label htmlFor="login-password">Password</label>
          <button type="button" className="link-btn" onClick={onForgot}>
            Forgot password?
          </button>
        </div>
        <input
          id="login-password"
          type="password"
          className="input"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Signing in…" : "Sign in"}
      </button>
      <p className="auth-hint">New team members join by invitation from an owner or admin.</p>
      <p className="auth-hint">
        A client? <a href="/portal">Sign in to your client account</a>.
      </p>
    </form>
  );
}

/**
 * Second sign-in step for members with two-factor authentication: a code from their authenticator
 * app, or one of their backup codes (Better Auth's two-factor plugin).
 */
function TwoFactorForm({
  onAuthenticated,
  onBack,
}: {
  onAuthenticated: () => Promise<void>;
  onBack: () => void;
}) {
  const [code, setCode] = useState("");
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [trustDevice, setTrustDevice] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const value = code.replaceAll(/\s/g, "");
    if (!value) {
      setError(useBackupCode ? "Enter a backup code." : "Enter the 6-digit code.");
      return;
    }
    setSubmitting(true);
    try {
      await apiSend(
        useBackupCode
          ? "/api/auth/two-factor/verify-backup-code"
          : "/api/auth/two-factor/verify-totp",
        "POST",
        { code: value, trustDevice },
      );
      await onAuthenticated();
    } catch (err) {
      setError(errorMessage(err, "That code didn't work. Try again."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Two-factor authentication</h1>
      <p className="muted">
        {useBackupCode
          ? "Enter one of the backup codes you saved when you turned on two-factor authentication. Each code works once."
          : "Enter the 6-digit code from your authenticator app."}
      </p>
      <FormError message={error} />
      <div className="field">
        <label htmlFor="login-code">{useBackupCode ? "Backup code" : "Code"}</label>
        <input
          id="login-code"
          className="input"
          autoComplete="one-time-code"
          inputMode={useBackupCode ? "text" : "numeric"}
          autoFocus
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
      </div>
      <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
        <input
          type="checkbox"
          checked={trustDevice}
          onChange={(e) => setTrustDevice(e.target.checked)}
        />
        Don't ask again on this device for 30 days
      </label>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Checking…" : "Verify"}
      </button>
      <p className="auth-hint">
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            setUseBackupCode((v) => !v);
            setCode("");
            setError(null);
          }}
        >
          {useBackupCode ? "Use your authenticator app instead" : "Use a backup code instead"}
        </button>
        {" · "}
        <button type="button" className="link-btn" onClick={onBack}>
          Back to sign in
        </button>
      </p>
    </form>
  );
}

function ForgotPasswordForm({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setError("Enter the email address on your account.");
      return;
    }
    setSubmitting(true);
    try {
      await apiSend("/api/auth/forgot-password", "POST", { email: trimmed });
      setSent(true);
    } catch (err) {
      // 503 means the server has no email transport configured; anything else is shown as-is.
      setError(errorMessage(err, "Couldn't send a reset email. Try again later."));
    } finally {
      setSubmitting(false);
    }
  };

  if (sent) {
    return (
      <div className="auth-form">
        <h1 className="auth-title">Check your email</h1>
        <p className="muted">
          If an account exists for <strong>{email.trim()}</strong>, we've sent a link to reset your
          password.
        </p>
        <button type="button" className="btn auth-submit" onClick={onBack}>
          Back to sign in
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Reset your password</h1>
      <p className="muted" style={{ marginTop: 0 }}>
        Enter your account email and we'll send you a reset link.
      </p>
      <FormError message={error} />
      <div className="field">
        <label htmlFor="forgot-email">Email</label>
        <input
          id="forgot-email"
          type="email"
          className="input"
          autoComplete="email"
          autoFocus
          placeholder="jane@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Sending…" : "Send reset link"}
      </button>
      <button type="button" className="link-btn" onClick={onBack}>
        Back to sign in
      </button>
    </form>
  );
}

function ResetPasswordForm({
  token,
  invite,
  onDone,
  onSignedIn,
}: {
  token: string;
  invite: boolean;
  onDone: () => void;
  onSignedIn: () => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = passwordProblem(password, confirm);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiSend<{ user?: unknown }>("/api/auth/reset-password", "POST", {
        token,
        password,
      });
      if (res && res.user) {
        await onSignedIn();
        return;
      }
      setDone(true);
    } catch (err) {
      setError(
        errorMessage(
          err,
          invite
            ? "This invite link is invalid or has expired. Ask the person who invited you to send a new one."
            : "This reset link is invalid or has expired.",
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (done) {
    return (
      <div className="auth-form">
        <h1 className="auth-title">{invite ? "Password set" : "Password updated"}</h1>
        <p className="muted">
          {invite
            ? "Your account is ready. Sign in with your email and new password."
            : "You can now sign in with your new password."}
        </p>
        <button type="button" className="btn primary auth-submit" onClick={onDone}>
          Go to sign in
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">{invite ? "Set your password" : "Choose a new password"}</h1>
      {invite ? (
        <p className="muted" style={{ marginTop: 0 }}>
          You've been invited to {APP_NAME}. Choose a password to finish setting up your account.
        </p>
      ) : null}
      <FormError message={error} />
      <div className="field">
        <label htmlFor="reset-password">{invite ? "Password" : "New password"}</label>
        <input
          id="reset-password"
          type="password"
          className="input"
          autoComplete="new-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <span className="field-hint">At least {MIN_PASSWORD_LENGTH} characters.</span>
      </div>
      <div className="field">
        <label htmlFor="reset-confirm">
          {invite ? "Confirm password" : "Confirm new password"}
        </label>
        <input
          id="reset-confirm"
          type="password"
          className="input"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting || !token}>
        {submitting ? "Saving…" : invite ? "Set password" : "Set new password"}
      </button>
      <button type="button" className="link-btn" onClick={onDone}>
        Back to sign in
      </button>
    </form>
  );
}
