import { expect, test } from "@playwright/test";

import { HOST_COOKIE, isHostRequest, lanModeEnabled } from "../src/lib/host-access";

function cookies(jar: Record<string, string>) {
  return { get: (name: string) => (name in jar ? { value: jar[name] } : undefined) };
}

test("without LAN mode every request is local, because nothing else can connect", () => {
  const env = {} as unknown as NodeJS.ProcessEnv;
  expect(lanModeEnabled(env)).toBe(false);
  expect(isHostRequest(cookies({}), env)).toBe(true);
});

test("in LAN mode host rights need the launcher's secret, not a header", () => {
  const env = { TURKIFY_LAN_TOKEN: "lan", TURKIFY_HOST_TOKEN: "host" } as unknown as NodeJS.ProcessEnv;
  expect(isHostRequest(cookies({ [HOST_COOKIE]: "host" }), env)).toBe(true);

  // A paired phone holds the pairing cookie and nothing else.
  expect(isHostRequest(cookies({ turkify_lan: "lan" }), env)).toBe(false);
  // Guessing the cookie name is not enough.
  expect(isHostRequest(cookies({ [HOST_COOKIE]: "wrong" }), env)).toBe(false);
  expect(isHostRequest(cookies({}), env)).toBe(false);
});

test("LAN mode without a host token grants nobody host rights", () => {
  // Fail closed: better that the owner loses the download button than that a
  // device on the network gains it.
  const env = { TURKIFY_LAN_TOKEN: "lan" } as unknown as NodeJS.ProcessEnv;
  expect(isHostRequest(cookies({ [HOST_COOKIE]: "anything" }), env)).toBe(false);
});
