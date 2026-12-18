/**
 * Installable app (PWA) and Web Push in the browser: registers public/sw.js and subscribes this
 * device to push notifications (Your account → Push notifications).
 */
import { APP_COMMIT } from "../../shared/version";

/** Registers the service worker once the page has loaded. Safe to call more than once. */
export function registerServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const register = () => {
    // The build commit in the URL gives each deploy its own shell cache (see public/sw.js).
    navigator.serviceWorker
      .register(`/sw.js?v=${encodeURIComponent(APP_COMMIT)}`, { scope: "/" })
      .catch((err) => console.warn("Service worker registration failed", err));
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

export type PushSupport =
  | { supported: true }
  | { supported: false; reason: "unsupported" | "insecure" | "ios-not-installed" };

/** True when running as the installed app (home screen / dock), not in a browser tab. */
export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function isIos(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** Whether this browser can get push notifications, and if not, why. */
export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return { supported: false, reason: "unsupported" };
  if (!window.isSecureContext) return { supported: false, reason: "insecure" };
  const hasApis =
    "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  // iPhone and iPad get Web Push only in an app added to the Home Screen (iOS 16.4+).
  if (isIos() && !isStandalone()) return { supported: false, reason: "ios-not-installed" };
  return hasApis ? { supported: true } : { supported: false, reason: "unsupported" };
}

function applicationServerKey(base64Url: string): Uint8Array<ArrayBuffer> {
  const b64 = base64Url.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** This browser's current push subscription, or null. */
export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (pushSupport().supported !== true) return null;
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/**
 * Asks for permission and subscribes this browser with the server's VAPID public key. A
 * subscription made with a different key (the server made new keys) is replaced.
 */
export async function subscribeToPush(publicKey: string): Promise<PushSubscriptionJSON> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted")
    throw new Error(
      permission === "denied"
        ? "Notifications are blocked for this site. Allow them in your browser's site settings."
        : "Notifications weren't allowed.",
    );
  registerServiceWorker();
  const reg = await navigator.serviceWorker.ready;
  const key = applicationServerKey(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const current = sub.options.applicationServerKey
      ? new Uint8Array(sub.options.applicationServerKey)
      : null;
    if (!current || current.length !== key.length || current.some((b, i) => b !== key[i])) {
      await sub.unsubscribe();
      sub = null;
    }
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return sub.toJSON();
}

/** A short name for this device, e.g. "Chrome on Android", shown in the device list. */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone/.test(ua)
      ? "iPhone"
      : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
        ? "iPad"
        : /Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  return `${isStandalone() ? "Freshbos app" : browser}${os ? ` on ${os}` : ""}`;
}

/** A phone or tablet (touch first): offer the camera for receipts. */
export function isTouchDevice(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(pointer: coarse)").matches === true || navigator.maxTouchPoints > 0;
}
