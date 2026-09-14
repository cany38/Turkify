import { expect, test } from "@playwright/test";

import { hostOnlyRejection } from "../src/lib/lan-guard";
import { HOST_COOKIE } from "../src/lib/host-access";

function request(jar: Record<string, string>) {
  return {
    cookies: { get: (name: string) => (name in jar ? { value: jar[name] } : undefined) },
  };
}

const ORIGINAL = { lan: process.env.TURKIFY_LAN_TOKEN, host: process.env.TURKIFY_HOST_TOKEN };

test.afterEach(() => {
  if (ORIGINAL.lan === undefined) delete process.env.TURKIFY_LAN_TOKEN;
  else process.env.TURKIFY_LAN_TOKEN = ORIGINAL.lan;
  if (ORIGINAL.host === undefined) delete process.env.TURKIFY_HOST_TOKEN;
  else process.env.TURKIFY_HOST_TOKEN = ORIGINAL.host;
});

test("a paired phone is refused on the host-only endpoints", async () => {
  process.env.TURKIFY_LAN_TOKEN = "lan";
  process.env.TURKIFY_HOST_TOKEN = "host";

  const rejected = hostOnlyRejection(request({ turkify_lan: "lan" }));
  expect(rejected).not.toBeNull();
  expect(rejected!.status).toBe(403);
  const body = (await rejected!.json()) as { code?: string };
  expect(body.code).toBe("HOST_ONLY");
});

test("spoofing a header no longer buys host rights", () => {
  // The old gate read the Host header, so `Host: localhost:3400` from any
  // device on the network was enough. Only the launcher's cookie counts now.
  process.env.TURKIFY_LAN_TOKEN = "lan";
  process.env.TURKIFY_HOST_TOKEN = "host";
  expect(hostOnlyRejection(request({}))?.status).toBe(403);
  expect(hostOnlyRejection(request({ turkify_host: "guess" }))?.status).toBe(403);
});

test("the browser the launcher opened passes through", () => {
  process.env.TURKIFY_LAN_TOKEN = "lan";
  process.env.TURKIFY_HOST_TOKEN = "host";
  expect(hostOnlyRejection(request({ [HOST_COOKIE]: "host" }))).toBeNull();
});

test("with LAN mode off nothing is gated, since only this machine can connect", () => {
  delete process.env.TURKIFY_LAN_TOKEN;
  delete process.env.TURKIFY_HOST_TOKEN;
  expect(hostOnlyRejection(request({}))).toBeNull();
});
