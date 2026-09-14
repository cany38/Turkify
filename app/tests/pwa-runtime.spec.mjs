import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import manifest from "../src/app/manifest.ts";

async function loadCapabilities() {
  try {
    return await import("../src/lib/runtime-capabilities.ts");
  } catch {
    return null;
  }
}

async function loadServiceWorker() {
  try {
    return await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
  } catch {
    return null;
  }
}

test("installed Turkify opens the dedicated independent PWA route", () => {
  assert.equal(manifest().start_url, "/pwa");
});

test("PWA runtime rejects catalog downloads while regular web keeps its capability", async () => {
  const capabilities = await loadCapabilities();

  assert.equal(capabilities?.canRuntimeDownload("pwa", true), false);
  assert.equal(capabilities?.canRuntimeDownload("default", true), true);
});

test("service worker bypasses API requests and handles PWA navigations", async () => {
  const source = await loadServiceWorker();
  assert.notEqual(source, null, "public/sw.js should exist");

  const listeners = new Map();
  const cache = {
    addAll: async () => undefined,
    match: async () => undefined,
    put: async () => undefined,
  };
  const context = {
    URL,
    caches: {
      delete: async () => true,
      keys: async () => [],
      match: async () => undefined,
      open: async () => cache,
    },
    fetch: async () => new Response("network"),
    self: {
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      location: { origin: "https://turkify.example" },
      skipWaiting() {},
      clients: { claim: async () => undefined },
    },
  };
  vm.runInNewContext(source, context);

  const fetchListener = listeners.get("fetch");
  assert.equal(typeof fetchListener, "function");

  let apiResponse;
  fetchListener({
    request: {
      method: "GET",
      mode: "cors",
      url: "https://turkify.example/api/search?q=test",
    },
    respondWith(value) {
      apiResponse = value;
    },
  });
  assert.equal(apiResponse, undefined);

  let navigationResponse;
  fetchListener({
    request: {
      method: "GET",
      mode: "navigate",
      url: "https://turkify.example/pwa",
    },
    respondWith(value) {
      navigationResponse = value;
    },
  });
  assert.equal(typeof navigationResponse?.then, "function");
  assert.equal((await navigationResponse).status, 200);
});
