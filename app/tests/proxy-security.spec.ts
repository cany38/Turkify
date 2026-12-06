import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";

import { proxy } from "../src/proxy";

const ORIGIN = "http://localhost:3400";
const ORIGINAL = {
  lan: process.env.TURKIFY_LAN_TOKEN,
  host: process.env.TURKIFY_HOST_TOKEN,
  pwaHosts: process.env.TURKIFY_PWA_HOSTS,
};

function request(
  path: string,
  init?: { method?: string; headers?: Record<string, string> },
): NextRequest {
  return new NextRequest(`${ORIGIN}${path}`, {
    method: init?.method ?? "GET",
    headers: { host: "localhost:3400", ...(init?.headers ?? {}) },
  });
}

test.beforeEach(() => {
  delete process.env.TURKIFY_LAN_TOKEN;
  delete process.env.TURKIFY_HOST_TOKEN;
  delete process.env.TURKIFY_PWA_HOSTS;
});

test.afterAll(() => {
  if (ORIGINAL.lan === undefined) delete process.env.TURKIFY_LAN_TOKEN;
  else process.env.TURKIFY_LAN_TOKEN = ORIGINAL.lan;
  if (ORIGINAL.host === undefined) delete process.env.TURKIFY_HOST_TOKEN;
  else process.env.TURKIFY_HOST_TOKEN = ORIGINAL.host;
  if (ORIGINAL.pwaHosts === undefined) delete process.env.TURKIFY_PWA_HOSTS;
  else process.env.TURKIFY_PWA_HOSTS = ORIGINAL.pwaHosts;
});

test("a side-effectful GET with no Fetch Metadata or Referer is refused", () => {
  expect(proxy(request("/api/media/list")).status).toBe(403);
  expect(proxy(request("/api/devices")).status).toBe(403);
  expect(proxy(request("/api/device-keys")).status).toBe(403);
});

test("browser same-origin metadata and the frame policy pass", () => {
  const response = proxy(
    request("/api/media/list", { headers: { "sec-fetch-site": "same-origin" } }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
});

test("a same-origin Referer is enough when Fetch Metadata is absent", () => {
  const response = proxy(
    request("/api/devices", { headers: { referer: `${ORIGIN}/settings` } }),
  );
  expect(response.status).toBe(200);
});

test("foreign, malformed and cross-site requests are refused", () => {
  expect(
    proxy(request("/api/devices", { headers: { referer: "https://evil.example/" } })).status,
  ).toBe(403);
  expect(proxy(request("/api/devices", { headers: { referer: "not a url" } })).status).toBe(403);
  expect(
    proxy(request("/api/devices", { headers: { "sec-fetch-site": "cross-site" } })).status,
  ).toBe(403);
});

test("the explicit server-to-server marker is accepted, cross-site metadata is not", () => {
  expect(
    proxy(request("/api/media/list", { headers: { "x-turkify-client": "1" } })).status,
  ).toBe(200);
  expect(
    proxy(
      request("/api/media/list", {
        headers: { "sec-fetch-site": "cross-site", "x-turkify-client": "1" },
      }),
    ).status,
  ).toBe(403);
});

test("the media byte endpoint is covered by the same gate", () => {
  expect(proxy(request("/api/media?f=song.mp3")).status).toBe(403);
  expect(
    proxy(request("/api/media?f=song.mp3", { headers: { "sec-fetch-site": "same-origin" } }))
      .status,
  ).toBe(200);
});

test("static pages and the pairing navigation stay open", () => {
  expect(proxy(request("/")).status).toBe(200);
  expect(proxy(request("/api/server/pair?token=x")).status).toBe(200);
});