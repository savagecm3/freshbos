/*
 * Freshbos service worker: makes the app installable, keeps the app shell (HTML, scripts, styles,
 * icons) for offline starts, and shows push notifications (src/server/notifications/push.ts).
 *
 * It caches the app shell ONLY. API responses (/api/*), public client links (/view/*, /portal/*),
 * uploaded files and anything that isn't a GET are never cached: they hold financial data, so they
 * always go to the network. Registered as /sw.js?v=<build>, so each deploy gets a fresh cache.
 */
const VERSION = new URL(self.location.href).searchParams.get("v") || "dev";
const CACHE = `freshbos-shell-${VERSION}`;
const SHELL = ["/", "/manifest.webmanifest", "/favicon.svg", "/icons/icon-192.png"];

/** Paths whose responses may hold business data: never cached, never served from cache. */
const NEVER_CACHE = /^\/(api|view|portal|pay|files|oauth|\.well-known)(\/|$)/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("freshbos-shell-") && k !== CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

/** Built, content-hashed files and icons: they never change, so the cached copy is always right. */
function isStaticAsset(url) {
  return (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/favicon.svg" ||
    url.pathname === "/manifest.webmanifest"
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || NEVER_CACHE.test(url.pathname)) return;

  if (request.mode === "navigate") {
    // Pages: always the network (sign-in state, new deploys); the cached shell only when offline.
    // The shell holds no data: every page loads its data from /api after it starts.
    event.respondWith(
      fetch(request).catch(() => caches.match("/").then((cached) => cached || Response.error())),
    );
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response.ok && response.type === "basic") {
              const copy = response.clone();
              event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)));
            }
            return response;
          }),
      ),
    );
  }
});

// ---------------------------------------------------------------------------
// Push notifications
// ---------------------------------------------------------------------------

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = typeof data.title === "string" && data.title ? data.title : "Freshbos";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === "string" ? data.body : "",
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: typeof data.tag === "string" ? data.tag : undefined,
      data: { url: typeof data.url === "string" ? data.url : "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Same-origin paths only: a push can't send the user to another site.
  let target = new URL("/", self.location.origin);
  try {
    const candidate = new URL(event.notification.data?.url || "/", self.location.origin);
    if (candidate.origin === self.location.origin) target = candidate;
  } catch {
    // Keep the home page.
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin && "focus" in client) {
          return client
            .focus()
            .then((focused) =>
              focused && "navigate" in focused ? focused.navigate(target.href) : focused,
            );
        }
      }
      return self.clients.openWindow(target.href);
    }),
  );
});

// The browser renewed the subscription: save the new one (the session cookie goes with the request).
self.addEventListener("pushsubscriptionchange", (event) => {
  const old = event.oldSubscription;
  const options = old && old.options;
  if (!options || !options.applicationServerKey) return;
  event.waitUntil(
    self.registration.pushManager.subscribe(options).then((subscription) => {
      const json = subscription.toJSON();
      return fetch("/api/auth/push", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: json.keys,
          oldEndpoint: old.endpoint,
        }),
      });
    }),
  );
});
