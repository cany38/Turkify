import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { versionFor } from "../scripts/version-pwa-sw.mjs";

const source = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

function workerContext() {
  const listeners = new Map();
  const deleted = [];
  const stores = new Map();
  const control = { failPut: false };
  const context = {
    URL,
    caches: {
      open: async (name) => {
        if (!stores.has(name)) stores.set(name, {
          addAll: async () => undefined,
          match: async (request) => stores.get(name).values.get(String(request.url ?? request)),
          put: async (request, response) => {
            if (control.failPut) throw new Error("Cache API rejected the write");
            stores.get(name).values.set(String(request.url ?? request), response);
          },
          values: new Map(),
        });
        return stores.get(name);
      },
      keys: async () => [...stores.keys()],
      delete: async (name) => { deleted.push(name); stores.delete(name); return true; },
      match: async (request) => {
        for (const store of stores.values()) {
          const value = store.values.get(String(request.url ?? request));
          if (value) return value;
        }
        return undefined;
      },
    },
    fetch: async () => new Response("network", { status: 200 }),
    self: {
      addEventListener: (type, listener) => listeners.set(type, listener),
      location: { origin: "https://turkify.example" },
      skipWaitingCalls: 0,
      skipWaiting() { this.skipWaitingCalls += 1; },
      clients: { claimCalls: 0, async claim() { this.claimCalls += 1; } },
    },
  };
  vm.runInNewContext(source, context);
  return { listeners, deleted, stores, context, control };
}

async function fire(listeners, type, event = {}) {
  const pending = [];
  event.waitUntil = (promise) => pending.push(promise);
  listeners.get(type)(event);
  await Promise.all(pending);
}

function versionFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwa-version-"));
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "public"), { recursive: true });
  for (const name of ["package.json", "package-lock.json", "next.config.ts"]) fs.writeFileSync(path.join(root, name), "{}\n");
  fs.writeFileSync(path.join(root, "src/a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, "public/icon.png"), "icon");
  return root;
}

test("cache version is stable, application-sensitive and newline-insensitive", () => {
  const root = versionFixture();
  const other = versionFixture();
  try {
    const textFiles = {
      "src/a.ts": "export const a = 1;\n",
      "src/style.css": "a{b:c}\n",
      "public/data.json": "{\"a\":1}\n",
    };
    for (const [name, contents] of Object.entries(textFiles)) {
      fs.writeFileSync(path.join(root, name), contents);
      fs.writeFileSync(path.join(other, name), contents);
    }

    const first = versionFor(root);
    assert.equal(first, versionFor(root));
    fs.writeFileSync(path.join(root, "public/sw.js"), "one");
    assert.equal(versionFor(root), first);
    fs.writeFileSync(path.join(root, "public/sw.js"), "two");
    assert.equal(versionFor(root), first);

    for (const [name, contents] of Object.entries(textFiles)) {
      fs.writeFileSync(path.join(other, name), contents.replace(/\n/g, "\r\n"));
      assert.equal(versionFor(other), first, `${name} CRLF must hash like LF`);
      fs.writeFileSync(path.join(other, name), contents);
    }

    fs.writeFileSync(path.join(other, "src/a.ts"), "export const a = 2;\n");
    assert.notEqual(versionFor(other), first);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("cache version changes when binary bytes differ only by CR/LF", () => {
  for (const extension of ["png", "woff", "woff2", "ico"]) {
    const root = versionFixture();
    try {
      const file = path.join(root, `public/icon.${extension}`);
      fs.writeFileSync(file, Buffer.from([0x00, 0x0d, 0x0a, 0xff]));
      const first = versionFor(root);
      fs.writeFileSync(file, Buffer.from([0x00, 0x0a, 0x0d, 0xff]));
      assert.notEqual(versionFor(root), first, `${extension} must hash raw bytes`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("install and activate clean only stale PWA caches", async () => {
  const { listeners, deleted, stores, context } = workerContext();
  stores.set("turkify-pwa-old", { values: new Map() });
  stores.set("other-cache", { values: new Map() });
  await fire(listeners, "install");
  assert.equal(context.self.skipWaitingCalls, 1);
  await fire(listeners, "activate");
  assert.deepEqual(deleted, ["turkify-pwa-old"]);
  assert.equal(stores.has("other-cache"), true);
  assert.equal(context.self.clients.claimCalls, 1);
});

test("networkFirst caches 200 and falls back to the shell", async () => {
  const { listeners, stores } = workerContext();
  const cacheName = source.match(/CACHE_NAME = "([^"]+)"/)[1];
  let responsePromise;
  listeners.get("fetch")({
    request: { method: "GET", mode: "navigate", url: "https://turkify.example/pwa" },
    respondWith: (value) => { responsePromise = value; },
  });
  assert.equal((await responsePromise).status, 200);
  assert.equal(stores.get(cacheName).values.has("https://turkify.example/pwa"), true);
});

test("networkFirst keeps the network response when cache.put rejects", async () => {
  const { listeners, stores, context, control } = workerContext();
  const cacheName = source.match(/CACHE_NAME = "([^"]+)"/)[1];
  const cache = await context.caches.open(cacheName);
  await cache.put("https://turkify.example/pwa", new Response("stale", { status: 200 }));
  control.failPut = true;
  context.fetch = async () => new Response("fresh", { status: 200 });

  let responsePromise;
  listeners.get("fetch")({
    request: { method: "GET", mode: "navigate", url: "https://turkify.example/pwa" },
    respondWith: (value) => { responsePromise = value; },
  });

  assert.equal(await (await responsePromise).text(), "fresh");
  assert.equal(stores.get(cacheName).values.has("https://turkify.example/pwa"), true);
});

test("cacheFirst keeps the network response when cache.put rejects", async () => {
  const { listeners, context, control } = workerContext();
  const cacheName = source.match(/CACHE_NAME = "([^"]+)"/)[1];
  await context.caches.open(cacheName);
  control.failPut = true;
  context.fetch = async () => new Response("fresh asset", { status: 200 });

  let responsePromise;
  listeners.get("fetch")({
    request: { method: "GET", mode: "cors", url: "https://turkify.example/icon-192.png" },
    respondWith: (value) => { responsePromise = value; },
  });

  assert.equal(await (await responsePromise).text(), "fresh asset");
});

test("install precaches same-origin JS/CSS referenced by the shell", async () => {
  const { listeners, stores, context } = workerContext();
  const cacheName = source.match(/CACHE_NAME = "([^"]+)"/)[1];
  context.fetch = async (input) => {
    const url = String(input?.url ?? input);
    if (url === "/pwa" || url === "https://turkify.example/pwa") {
      return new Response(
        '<script src="/_next/static/chunks/app.js"></script>' +
          '<link rel="stylesheet" href="/_next/static/css/app.css">' +
          '<script src="https://cdn.example/evil.js"></script>',
        { status: 200 },
      );
    }
    if (url.startsWith("https://turkify.example/_next/static/")) {
      return new Response("asset", { status: 200 });
    }
    return new Response("missing", { status: 404 });
  };

  await fire(listeners, "install");

  const values = stores.get(cacheName).values;
  assert.equal(values.has("https://turkify.example/_next/static/chunks/app.js"), true);
  assert.equal(values.has("https://turkify.example/_next/static/css/app.css"), true);
  assert.equal(values.has("https://cdn.example/evil.js"), false);
});

test("cacheFirst serves a cached response without network", async () => {
  const { listeners, stores } = workerContext();
  const cacheName = source.match(/CACHE_NAME = "([^"]+)"/)[1];
  const cached = new Response("cached", { status: 200 });
  stores.set(cacheName, { values: new Map() });
  stores.get(cacheName).values.set("https://turkify.example/icon-192.png", cached);
  let responsePromise;
  listeners.get("fetch")({
    request: { method: "GET", mode: "cors", url: "https://turkify.example/icon-192.png" },
    respondWith: (value) => { responsePromise = value; },
  });
  assert.equal(await responsePromise, cached);
});

test("API, manifest and Range requests bypass the service worker", () => {
  const { listeners } = workerContext();
  for (const request of [
    { method: "GET", mode: "cors", url: "https://turkify.example/api/search?q=x" },
    { method: "GET", mode: "navigate", url: "https://turkify.example/manifest.webmanifest" },
    { method: "GET", mode: "cors", url: "https://turkify.example/audio.m4a", headers: { has: (name) => name === "range" } },
  ]) {
    let called = false;
    listeners.get("fetch")({ request, respondWith: () => { called = true; } });
    assert.equal(called, false, request.url);
  }
});

test("206 responses are never cached", async () => {
  const { listeners, stores, context } = workerContext();
  context.fetch = async () => new Response("partial", { status: 206 });
  const cacheName = source.match(/CACHE_NAME = "([^"]+)"/)[1];
  let responsePromise;
  listeners.get("fetch")({
    request: { method: "GET", mode: "navigate", url: "https://turkify.example/pwa" },
    respondWith: (value) => { responsePromise = value; },
  });
  await responsePromise;
  assert.equal(stores.has(cacheName), false);
});
