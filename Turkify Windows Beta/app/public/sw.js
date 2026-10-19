/**
 * Turkify service worker: kurulabilir uygulama (PWA) destegi.
 *
 * Kapsam disi birakilanlar:
 * - `/api/*` her zaman network: ses dosyalari (206 range) ve kutuphane
 *   verisi service worker onbellegine girmez, calma bolunmez.
 * - `/_next/*` her zaman network: dev/HMR ve build ciktisi bayatlamaz.
 * - range istekleri her zaman network: ses akisi kesintiye ugramaz.
 *
 * Geri kalani: sayfa gecisleri network-first (`/` yedegiyle),
 * public ikon/kapaklar cache-first.
 */
const SHELL_CACHE = "turkify-shell-v1";
const SHELL = ["/", "/icon-192.png", "/icon-512.png", "/maskable-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== SHELL_CACHE).map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (url.pathname.startsWith("/_next/")) return;
  if (request.headers.has("range")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // Only a good page may replace the offline shell: one error page
          // cached as "/" would be served to every later offline open.
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy));
          }
          return response;
        })
        // Offline: the cached "/" shell answers every page move.
        .catch(() => caches.match("/")),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ||
        fetch(request).then((response) => {
          const copy = response.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          return response;
        }),
    ),
  );
});
