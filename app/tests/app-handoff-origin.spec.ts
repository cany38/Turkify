import { expect, test } from "@playwright/test";

import { isAllowedHandoffOrigin } from "../src/lib/app-handoff";

test("the handoff origin check accepts the local forms the app can be opened on", () => {
  expect(isAllowedHandoffOrigin("http://localhost:3400", "localhost:3400")).toBe(true);
  expect(isAllowedHandoffOrigin("http://127.0.0.1:3400", "localhost:3400")).toBe(true);
  expect(isAllowedHandoffOrigin("http://[::1]:3400", "[::1]:3400")).toBe(true);
  expect(isAllowedHandoffOrigin("https://localhost:3400", "localhost:3400")).toBe(true);
  // A Host header without an explicit port falls back to the request port.
  expect(isAllowedHandoffOrigin("http://localhost:3400", "localhost", "3400")).toBe(true);
});

test("the handoff origin check still refuses a different host or port", () => {
  expect(isAllowedHandoffOrigin("http://localhost:3401", "localhost:3400")).toBe(false);
  expect(isAllowedHandoffOrigin("https://evil.example", "localhost:3400")).toBe(false);
  expect(isAllowedHandoffOrigin("http://192.168.1.20:3400", "localhost:3400")).toBe(false);
  expect(isAllowedHandoffOrigin("not a url", "localhost:3400")).toBe(false);
  expect(isAllowedHandoffOrigin("http://localhost:3400", "")).toBe(false);
});