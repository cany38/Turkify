import assert from "node:assert/strict";
import test from "node:test";

import { NextRequest } from "next/server.js";
import { proxy } from "../src/proxy.ts";

function request(url, host, method = "GET", origin, extraHeaders = {}) {
  const headers = { host, ...extraHeaders };
  if (origin) headers.origin = origin;
  return new NextRequest(url, { method, headers });
}

function withHosts(hosts, action) {
  const previousHosts = process.env.TURKIFY_PWA_HOSTS;
  const previousLan = process.env.TURKIFY_LAN_TOKEN;
  if (hosts === undefined) delete process.env.TURKIFY_PWA_HOSTS;
  else process.env.TURKIFY_PWA_HOSTS = hosts;
  delete process.env.TURKIFY_LAN_TOKEN;
  try {
    return action();
  } finally {
    if (previousHosts === undefined) delete process.env.TURKIFY_PWA_HOSTS;
    else process.env.TURKIFY_PWA_HOSTS = previousHosts;
    if (previousLan !== undefined) process.env.TURKIFY_LAN_TOKEN = previousLan;
  }
}

test("hosted PWA host can open /pwa", () => {
  withHosts("turkify.example", () => {
    const response = proxy(request("http://turkify.example/pwa", "turkify.example"));
    assert.equal(response.status, 200);
  });
});

test("hosted root redirects to /pwa with 307", () => {
  withHosts("turkify.example", () => {
    const response = proxy(request("http://turkify.example/", "turkify.example"));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), "http://turkify.example/pwa");
  });
});

test("hosted unknown host is rejected", () => {
  withHosts("turkify.example", () => {
    const response = proxy(request("http://elsewhere.example/pwa", "elsewhere.example"));
    assert.equal(response.status, 403);
  });
});

test("host names are case insensitive and may carry a port", () => {
  withHosts("turkify.example", () => {
    const response = proxy(request("https://turkify.example/pwa", "TURKIFY.EXAMPLE:443"));
    assert.equal(response.status, 200);
  });
});

test("hosted static shell assets remain open", () => {
  withHosts("turkify.example", () => {
    for (const path of ["/manifest.webmanifest", "/sw.js", "/icon-192.png", "/covers/demo.svg", "/fonts/a.woff2", "/_next/static/a.js"]) {
      const response = proxy(request(`http://turkify.example${path}`, "turkify.example"));
      assert.equal(response.status, 200, path);
    }
  });
});

test("hosted allowed API methods continue through same-origin gate", () => {
  withHosts("turkify.example", () => {
    assert.equal(
      proxy(request("http://turkify.example/api/search?q=x", "turkify.example", "GET", undefined, { "x-turkify-client": "1" })).status,
      200,
    );
    assert.equal(
      proxy(request("http://turkify.example/api/suggest?q=x", "turkify.example", "GET", undefined, { "x-turkify-client": "1" })).status,
      200,
    );
    assert.equal(proxy(request("http://turkify.example/api/pwa/resolve", "turkify.example", "POST", "https://turkify.example")).status, 200);
  });
});

test("hosted resolver POST still requires its own origin", () => {
  withHosts("turkify.example", () => {
    const response = proxy(request("http://turkify.example/api/pwa/resolve", "turkify.example", "POST"));
    assert.equal(response.status, 403);
  });
});

test("local downloads stay closed even on a loopback URL", () => {
  withHosts("turkify.example", () => {
    const allowed = proxy(request("http://turkify.example/api/download", "turkify.example"));
    assert.equal(allowed.status, 404);
    const loopback = proxy(request("http://127.0.0.1:3410/api/download", "127.0.0.1:3410"));
    assert.equal(loopback.status, 403);
  });
});

test("local mode is unchanged when hosting env is absent", () => {
  withHosts(undefined, () => {
    assert.equal(proxy(request("http://127.0.0.1/pwa", "127.0.0.1")).status, 200);
    assert.equal(proxy(request("http://elsewhere.example/pwa", "elsewhere.example")).status, 403);
  });
});

test("blank hosting env also leaves local mode unchanged", () => {
  withHosts(" , ", () => {
    const response = proxy(request("http://elsewhere.example/pwa", "elsewhere.example"));
    assert.equal(response.status, 403);
  });
});

test("LAN pairing rules are unchanged without hosting env", () => {
  const previous = process.env.TURKIFY_LAN_TOKEN;
  delete process.env.TURKIFY_PWA_HOSTS;
  process.env.TURKIFY_LAN_TOKEN = "secret-test-token";
  try {
    const response = proxy(request("http://127.0.0.1/pwa", "127.0.0.1"));
    assert.equal(response.status, 403);
  } finally {
    if (previous === undefined) delete process.env.TURKIFY_LAN_TOKEN;
    else process.env.TURKIFY_LAN_TOKEN = previous;
  }
});
