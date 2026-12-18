// Shared "not found / failed to load" states and an error-reporting action runner for document pages.
import type { ReactNode } from "react";
import { useToast } from "../../components/toast";

export function errorMessage(err: unknown, fallback = "Something went wrong"): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

/** Shown when a record id doesn't exist (deleted, mistyped) or failed to load, instead of spinning forever. */
export function NotFoundState({
  title,
  error,
  onBack,
  backLabel = "Go back",
  children,
}: {
  title: string;
  error?: unknown;
  onBack?: () => void;
  backLabel?: string;
  children?: ReactNode;
}) {
  return (
    <div className="card pad" style={{ maxWidth: 560, margin: "40px auto", textAlign: "center" }}>
      <h1 style={{ fontSize: 22, margin: "0 0 8px" }}>{title}</h1>
      <p className="muted" style={{ margin: "0 0 16px" }}>
        {error
          ? `It couldn't be loaded: ${errorMessage(error)}`
          : (children ?? "It may have been deleted, or the link is wrong.")}
      </p>
      {onBack ? (
        <button type="button" className="btn primary" onClick={onBack}>
          {backLabel}
        </button>
      ) : null}
    </div>
  );
}

/**
 * Runs an async action and shows an error toast if it throws, so failures are never silent
 * unhandled promise rejections. Resolves to the action's result, or undefined on failure.
 */
export function useRunAction() {
  const toast = useToast();
  return async function run<T>(action: () => Promise<T>, failure: string): Promise<T | undefined> {
    try {
      return await action();
    } catch (err) {
      toast(`${failure}: ${errorMessage(err)}`, "error");
      return undefined;
    }
  };
}
