const CACHE_NAME = "turkify-pwa-94a46c4928e6621b";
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
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => precacheBuildAssets()),
  );
  self.skipWaiting();
});

// The first page load happens before this worker controls it, so its JS/CSS
// never reaches the runtime cache. Ask for the freshly rendered shell and
// precache the same-origin build assets it references; otherwise a first
// offline reopen can have HTML without the code needed to hydrate it.
const ASSET_ATTRIBUTE = /(?:src|href)=["']([^"']+)["']/gi;
const BUILD_ASSET = /^\/_next\/static\/.+\.(?:js|css|woff2?)$/i;

async function precacheBuildAssets() {
  try {
    const response = await fetch("/pwa", { cache: "no-store" });
    if (!response.ok || response.status !== 200) return;
    const html = await response.text();
    const urls = new Set();
    for (const match of html.matchAll(ASSET_ATTRIBUTE)) {
      let url;
      try {
        url = new URL(match[1], self.location.origin);
      } catch {
        continue;
      }
      if (url.origin === self.location.origin && BUILD_ASSET.test(url.pathname)) {
        urls.add(url.href);
      }
    }
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(
      [...urls].map(async (url) => {
        try {
          const asset = await fetch(url);
          if (asset.ok && asset.status === 200) await cache.put(url, asset);
        } catch {
          // A missing optional asset must not fail the install; the runtime
          // cache can still pick it up on the next online visit.
        }
      }),
    );
  } catch {
    // The shell cache above remains the offline fallback.
  }
}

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
  let response;
  try {
    response = await fetch(request);
  } catch {
    return (await caches.match(request)) ?? (await caches.match("/pwa")) ?? (await caches.match("/"));
  }
  // BUG #028: Cache API forbids caching HTTP 206 Partial Content (throws TypeError in Safari/WebKit).
  // Only cache full 200 responses. A cache write failure is not a network
  // failure: the fresh response must still reach the page.
  if (response.ok && response.status === 200) {
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    } catch {
      // Quota/Cache API rejection: keep serving the network response.
    }
  }
  return response;
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    const fallback = await caches.match(request);
    if (fallback) return fallback;
    throw error;
  }
  // BUG #028: Check status === 200 to prevent TypeError: Cannot cache a partial response.
  // Keep the network response even when the cache refuses the write.
  if (response.ok && response.status === 200) {
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    } catch {
      // Quota/Cache API rejection: keep serving the network response.
    }
  }
  return response;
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
