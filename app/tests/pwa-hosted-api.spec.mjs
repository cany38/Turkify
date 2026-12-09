import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { NextRequest } from "next/server.js";
import { proxy } from "../src/proxy.ts";
import { POST as resolvePwa } from "../src/app/api/pwa/resolve/route.ts";

const ALLOWED = new Set(["/api/search", "/api/suggest", "/api/pwa/resolve"]);

function apiRoutes(directory, prefix = "/api") {
  const routes = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      routes.push(...apiRoutes(path.join(directory, entry.name), `${prefix}/${entry.name}`));
    } else if (entry.name === "route.ts") {
      routes.push(prefix);
    }
  }
  return routes;
}

function request(pathname, method) {
  return new NextRequest(`http://turkify.example${pathname}`, {
    method,
    headers: { host: "turkify.example" },
  });
}

test("every non-allowlisted API route is 404 for GET and POST", () => {
  const previous = process.env.TURKIFY_PWA_HOSTS;
  process.env.TURKIFY_PWA_HOSTS = "turkify.example";
  try {
    const appRoot = path.resolve(process.cwd());
    const routes = apiRoutes(path.join(appRoot, "src/app/api"));
    assert.ok(routes.length > 10);
    for (const route of routes.filter((route) => !ALLOWED.has(route))) {
      for (const method of ["GET", "POST"]) {
        assert.equal(proxy(request(route, method)).status, 404, `${method} ${route}`);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_PWA_HOSTS;
    else process.env.TURKIFY_PWA_HOSTS = previous;
  }
});

test("allowlisted routes reject the wrong method", () => {
  const previous = process.env.TURKIFY_PWA_HOSTS;
  process.env.TURKIFY_PWA_HOSTS = "turkify.example";
  try {
    for (const route of ALLOWED) {
      const wrongMethod = route === "/api/pwa/resolve" ? "GET" : "POST";
      assert.equal(proxy(request(route, wrongMethod)).status, 404, `${wrongMethod} ${route}`);
    }
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_PWA_HOSTS;
    else process.env.TURKIFY_PWA_HOSTS = previous;
  }
});

function resolverRequest() {
  return new NextRequest("http://turkify.example/api/pwa/resolve", {
    method: "POST",
    headers: { "content-type": "application/json", host: "turkify.example" },
    body: JSON.stringify({ title: "Example", artist: "Artist", duration: 100 }),
  });
}

test("hosted resolver never reads the server YouTube key", async () => {
  const oldFetch = globalThis.fetch;
  const oldHosts = process.env.TURKIFY_PWA_HOSTS;
  const oldKey = process.env.YOUTUBE_API_KEY;
  const urls = [];
  process.env.TURKIFY_PWA_HOSTS = "turkify.example";
  process.env.YOUTUBE_API_KEY = "dummy-server-key-must-not-be-used";
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    throw new Error("offline fixture");
  };
  try {
    const response = await resolvePwa(resolverRequest());
    assert.equal(response.status, 502);
    assert.equal(urls.some((url) => url.startsWith("https://www.googleapis.com/youtube/v3/search")), false);
    assert.ok(urls.some((url) => url.includes("youtubei/v1/search")));
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHosts === undefined) delete process.env.TURKIFY_PWA_HOSTS;
    else process.env.TURKIFY_PWA_HOSTS = oldHosts;
    if (oldKey === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = oldKey;
  }
});

test("local resolver keeps the existing backup-key fallback", async () => {
  const oldFetch = globalThis.fetch;
  const oldHosts = process.env.TURKIFY_PWA_HOSTS;
  const oldKey = process.env.YOUTUBE_API_KEY;
  const urls = [];
  delete process.env.TURKIFY_PWA_HOSTS;
  process.env.YOUTUBE_API_KEY = "dummy-local-backup-key";
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    throw new Error("offline fixture");
  };
  try {
    const response = await resolvePwa(resolverRequest());
    assert.equal(response.status, 502);
    assert.ok(urls.some((url) => url.startsWith("https://www.googleapis.com/youtube/v3/search")));
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHosts === undefined) delete process.env.TURKIFY_PWA_HOSTS;
    else process.env.TURKIFY_PWA_HOSTS = oldHosts;
    if (oldKey === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = oldKey;
  }
});
