// Fire a toast from outside React (e.g. the QueryClient). ToastProvider listens for this event.
export type NotifyKind = "default" | "success" | "error";
export const NOTIFY_EVENT = "freshbos:toast";

export function notify(msg: string, kind: NotifyKind = "default") {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NOTIFY_EVENT, { detail: { msg, kind } }));
}
