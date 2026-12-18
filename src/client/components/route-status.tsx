// Fallback screens used by the router: render errors, unknown URLs and pages the user's role can't open.
import type { ReactNode } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { errorMessage } from "../lib/api";

function StatusPanel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="route-status" role="alert">
      <h1>{title}</h1>
      {children}
    </div>
  );
}

export function RouteErrorScreen({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  return (
    <StatusPanel title="Something went wrong">
      <p className="muted">
        {APP_NAME} hit an error while showing this page: {errorMessage(error, "unknown error")}
      </p>
      <div className="route-status-actions">
        <button
          type="button"
          className="btn primary"
          onClick={() => {
            reset();
            void router.invalidate();
          }}
        >
          Try again
        </button>
        <Link to="/" className="btn">
          Go to Dashboard
        </Link>
        <a className="btn ghost" href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
          Report a problem
        </a>
      </div>
    </StatusPanel>
  );
}

export function NotFoundScreen() {
  return (
    <StatusPanel title="Page not found">
      <p className="muted">There's nothing at this address. It may have been moved or deleted.</p>
      <div className="route-status-actions">
        <Link to="/" className="btn primary">
          Go to Dashboard
        </Link>
      </div>
    </StatusPanel>
  );
}

export function NoAccessScreen({ homeTo = "/" }: { homeTo?: string | null }) {
  return (
    <StatusPanel title="You don't have access to this page">
      <p className="muted">
        Your role doesn't include this area. Ask the account owner or an admin if you need it.
      </p>
      {homeTo ? (
        <div className="route-status-actions">
          <Link to={homeTo} className="btn primary">
            {homeTo === "/" ? "Go to Dashboard" : "Go to your workspace"}
          </Link>
        </div>
      ) : null}
    </StatusPanel>
  );
}
