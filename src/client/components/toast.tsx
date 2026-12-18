import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, X, AlertCircle } from "lucide-react";
import { NOTIFY_EVENT } from "../lib/notify";
import type { NotifyKind } from "../lib/notify";

type ToastKind = "default" | "success" | "error";
type Toast = { id: number; msg: string; kind: ToastKind };
type ToastCtx = (msg: string, kind?: ToastKind) => void;

const Ctx = createContext<ToastCtx>(() => {});
export const useToast = () => useContext(Ctx);

/** Errors stay up longer so they can be read; hovering or focusing a toast pauses its timer. */
const DURATION_MS: Record<ToastKind, number> = { default: 4000, success: 4000, error: 8000 };

let counter = 0;

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: (id: number) => void }) {
  const remaining = useRef(DURATION_MS[toast.kind]);
  const startedAt = useRef(0);
  const timer = useRef<number | null>(null);

  const start = useCallback(() => {
    if (timer.current !== null) return;
    startedAt.current = Date.now();
    timer.current = window.setTimeout(() => onDismiss(toast.id), remaining.current);
  }, [onDismiss, toast.id]);

  const pause = useCallback(() => {
    if (timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
    remaining.current = Math.max(1000, remaining.current - (Date.now() - startedAt.current));
  }, []);

  useEffect(() => {
    start();
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
  }, [start]);

  return (
    <div
      className={`toast ${toast.kind}`}
      role={toast.kind === "error" ? "alert" : "status"}
      onMouseEnter={pause}
      onMouseLeave={start}
      onFocus={pause}
      onBlur={start}
    >
      {toast.kind === "success" && <Check size={17} aria-hidden="true" />}
      {toast.kind === "error" && <AlertCircle size={17} aria-hidden="true" />}
      <span className="t-msg">{toast.msg}</span>
      <button
        type="button"
        className="t-x"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback<ToastCtx>((msg, kind = "default") => {
    const id = ++counter;
    // Keep at most 5 on screen; the oldest go first.
    setToasts((t) => [...t, { id, msg, kind }].slice(-5));
  }, []);

  // Toasts fired outside React (lib/notify.ts), e.g. failed queries.
  useEffect(() => {
    const onNotify = (e: Event) => {
      const d = (e as CustomEvent<{ msg?: string; kind?: NotifyKind }>).detail;
      if (d?.msg) push(d.msg, d.kind);
    };
    window.addEventListener(NOTIFY_EVENT, onNotify);
    return () => window.removeEventListener(NOTIFY_EVENT, onNotify);
  }, [push]);

  return (
    <Ctx.Provider value={push}>
      {children}
      {/* Always mounted so screen readers pick up toasts added to it. */}
      <div className="toast-wrap" aria-live="polite" aria-relevant="additions">
        {toasts.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={dismiss} />
        ))}
      </div>
    </Ctx.Provider>
  );
}
