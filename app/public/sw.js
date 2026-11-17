/**
 * Turkify service worker: kurulabilir uygulama (PWA) destegi.
 *
 * Kapsam disi birakilanlar:
 * - `/api/*` her zaman network: ses dosyalari (206 range) ve kutuphane
 *   verisi service worker onbellegine girmez, calma bolunmez.
 * - `/_next/*` her zaman network: dev/HMR ve build ciktisi bayatlamaz.
 * - `/manifest.webmanifest` her zaman network: icerik istek basina uretilir.
 * - range istekleri her zaman network: ses akisi kesintiye ugramaz.
 *
 * Geri kalani: sayfa gecisleri network-first (`/` yedegiyle),
 * public ikon/kapaklar cache-first.
 */
const SHELL_CACHE = "turkify-shell-v2";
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
  if (url.pathname === "/manifest.webmanifest") return;
  // BUG #028: Range requests bypass Cache API to prevent TypeError on partial content
  if (request.headers && typeof request.headers.has === "function" && request.headers.has("range")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          // Only cache complete 200 responses
          if (response.ok && response.status === 200) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy));
          }
          return response;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(
      (hit) =>
        hit ||
        fetch(request).then((response) => {
          // BUG #028: Check status === 200 before put to prevent Cache API TypeError
          if (response.ok && response.status === 200) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        }).catch((err) => {
          return caches.match(request);
        }),
    ),
  );
});
