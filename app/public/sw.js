const CACHE_NAME = "turkify-pwa-shell-v2";
const APP_SHELL = [
  "/pwa",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/maskable-512.png",
  "/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names
          .filter((name) => name.startsWith("turkify-pwa-") && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      ),
    ),
  );
  event.waitUntil(self.clients.claim());
});

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    // BUG #028: Cache API forbids caching HTTP 206 Partial Content (throws TypeError in Safari/WebKit).
    // Only cache full 200 responses.
    if (response.ok && response.status === 200) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch {
    return (await caches.match(request)) ?? (await caches.match("/pwa")) ?? (await caches.match("/"));
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    // BUG #028: Check status === 200 to prevent TypeError: Cannot cache a partial response.
    if (response.ok && response.status === 200) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    const fallback = await caches.match(request);
    if (fallback) return fallback;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) {
    return;
  }
  // The manifest is generated per request and carries the LAN token.
  if (url.pathname === "/manifest.webmanifest") return;

  // BUG #028: Range requests (audio/video streaming) must bypass Cache API directly to network
  // to prevent TypeError and enable browser native range/seek handling.
  if (request.headers && typeof request.headers.has === "function" && request.headers.has("range")) {
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(cacheFirst(request));
});
