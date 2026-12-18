/**
 * OAuth sign-in and consent (`/oauth/consent`) for MCP clients such as Claude. Better Auth's
 * authorization endpoint (/api/auth/oauth2/authorize) sends the browser here with a signed copy of
 * the request. Signed-out visitors see the login screen first (AuthGate); then the member sees
 * which app is asking and where it sends them back to, can allow read-only access, and approves or
 * denies. Better Auth checks the signed request again and answers with the redirect.
 *
 * This page renders on its own, without the app's navigation.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Link2 } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useSession } from "../lib/session";
import { AuthLayout, FormError } from "./login";

const READ = "mcp:read";
const WRITE = "mcp:write";

type PublicClient = { client_id: string; client_name?: string; client_uri?: string };

function hostOf(uri: string): string {
  try {
    const url = new URL(uri);
    return url.host || `${url.protocol}//`;
  } catch {
    return uri;
  }
}

function isLoopback(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function OAuthConsentPage() {
  const search = typeof window === "undefined" ? "" : window.location.search;
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const clientId = query.get("client_id") ?? "";
  const redirectUri = query.get("redirect_uri") ?? "";
  const requested = (query.get("scope") ?? "").split(/\s+/).filter(Boolean);
  // A client that names no MCP scope gets both, as if it asked for what the server offers.
  const writeRequested = requested.includes(WRITE) || !requested.includes(READ);
  const { state: session } = useSession();

  const client = useQuery({
    queryKey: ["oauth-public-client", clientId],
    queryFn: () =>
      apiGet<PublicClient>(
        `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
      ),
    enabled: Boolean(clientId),
    retry: false,
  });
  const [readOnly, setReadOnly] = useState(false);
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = `Connect an app · ${APP_NAME}`;
  }, []);

  const decide = async (accept: boolean) => {
    setSubmitting(accept ? "approve" : "deny");
    setError(null);
    const scopes = requested.filter((s) => !(readOnly && s === WRITE));
    if (!requested.includes(READ) && !requested.includes(WRITE))
      scopes.push(READ, ...(readOnly ? [] : [WRITE]));
    try {
      const res = await apiSend<{ url: string }>("/api/auth/oauth2/consent", "POST", {
        accept,
        ...(accept ? { scope: scopes.join(" ") } : {}),
        oauth_query: search.replace(/^\?/, ""),
      });
      window.location.assign(res.url);
    } catch (err) {
      setError(errorMessage(err));
      setSubmitting(null);
    }
  };

  if (!clientId || !redirectUri) {
    return (
      <AuthLayout>
        <h1 className="auth-title">Can't connect this app</h1>
        <FormError message="This page needs a sign-in request from an app." />
        <p className="muted" style={{ fontSize: 13.5 }}>
          Start connecting again from the app, for example with <strong>Connect</strong> on the
          connector in Claude.
        </p>
      </AuthLayout>
    );
  }

  if (client.isLoading) {
    return (
      <AuthLayout>
        <p className="muted" aria-busy="true">
          Loading…
        </p>
      </AuthLayout>
    );
  }

  if (client.error || !client.data) {
    return (
      <AuthLayout>
        <h1 className="auth-title">Can't connect this app</h1>
        <FormError message={errorMessage(client.error, "This app isn't registered.")} />
        <p className="muted" style={{ fontSize: 13.5 }}>
          Start the connection again from the app. If it keeps failing, use a personal access token
          from Settings → API &amp; MCP Server instead.
        </p>
      </AuthLayout>
    );
  }

  const name = client.data.client_name || hostOf(clientId) || "An app";
  const publishedBy = clientId.startsWith("https://") ? hostOf(clientId) : null;
  const native = !/^https?:/.test(redirectUri);
  const loopback = isLoopback(redirectUri);
  const writeAllowed = writeRequested && !readOnly;
  const member = session?.user;

  return (
    <AuthLayout>
      <h1 className="auth-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Link2 size={20} aria-hidden="true" /> Connect {name}?
      </h1>
      <p style={{ margin: "0 0 12px", fontSize: 14 }}>
        <strong>{name}</strong> wants to use your {APP_NAME} books
        {member ? (
          <>
            {" "}
            as <strong>{member.name || member.email}</strong>
          </>
        ) : null}
        .
      </p>
      <dl style={{ display: "grid", gap: 6, margin: "0 0 14px", fontSize: 13.5 }}>
        <div>
          <dt className="muted" style={{ display: "inline" }}>
            Sends you back to:{" "}
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>
            <strong>{hostOf(redirectUri)}</strong>
          </dd>
        </div>
        <div>
          <dt className="muted" style={{ display: "inline" }}>
            App identity:{" "}
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>
            {publishedBy ? (
              <>
                published by <strong>{publishedBy}</strong>
              </>
            ) : (
              "self-registered (the name isn't verified)"
            )}
          </dd>
        </div>
      </dl>

      {loopback || native ? (
        <div
          className="notice warn"
          role="note"
          style={{ display: "flex", gap: 8, marginBottom: 14, fontSize: 13.5 }}
        >
          <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            {loopback
              ? "Access goes to a program on this computer. "
              : "Access goes to an app installed on this device. "}
            Only continue if you started connecting from that app just now.
          </span>
        </div>
      ) : null}

      <p style={{ margin: "0 0 6px", fontSize: 13.5 }}>It will be able to:</p>
      <ul style={{ margin: "0 0 14px", paddingLeft: 20, fontSize: 13.5, display: "grid", gap: 4 }}>
        <li>Read clients, invoices, estimates, expenses, payments, time and reports</li>
        {writeAllowed ? <li>Create and change records</li> : null}
        <li>Only what your role allows; you can disconnect it any time in Settings</li>
      </ul>

      {writeRequested ? (
        <label
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            fontSize: 13.5,
            marginBottom: 16,
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={readOnly}
            onChange={(e) => setReadOnly(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>
            <strong>Read-only</strong>: let it look things up and run reports, but not create, edit
            or delete anything
          </span>
        </label>
      ) : (
        <p className="muted" style={{ fontSize: 13.5, margin: "0 0 16px" }}>
          This app asked for read-only access.
        </p>
      )}

      <FormError message={error} />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn primary auth-submit"
          onClick={() => decide(true)}
          disabled={submitting !== null}
          style={{ flex: 1 }}
        >
          {submitting === "approve" ? "Connecting…" : "Allow"}
        </button>
        <button
          type="button"
          className="btn auth-submit"
          onClick={() => decide(false)}
          disabled={submitting !== null}
          style={{ flex: 1 }}
        >
          {submitting === "deny" ? "Cancelling…" : "Cancel"}
        </button>
      </div>
    </AuthLayout>
  );
}
