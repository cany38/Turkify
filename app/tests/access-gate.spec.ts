import { webcrypto } from "node:crypto";

import { expect, test } from "@playwright/test";

import {
  ACCESS_GATE,
  ACCESS_STORAGE_KEY,
  grantAccess,
  isAccessGateE2EMode,
  isAccessGranted,
  revokeAccess,
  shouldBypassAccessGate,
  verifyAccessPassword,
  type AccessStorage,
} from "../src/lib/access-gate";
import { makeAccessGateTestParams } from "./access-gate-fixtures";

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

function memoryStorage(): AccessStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

test("test parameters accept the right password and reject a wrong one", async () => {
  const params = await makeAccessGateTestParams();
  await expect(verifyAccessPassword("test-pass-123", params)).resolves.toBe(true);
  await expect(verifyAccessPassword("test-pass-123 ", params)).resolves.toBe(false);
  await expect(verifyAccessPassword("wrong-pass-456", params)).resolves.toBe(false);
});

test("password input is normalized with NFC, never trimmed", async () => {
  const params = await makeAccessGateTestParams("päss-✓");
  await expect(verifyAccessPassword("pa\u0308ss-✓", params)).resolves.toBe(true);
  await expect(verifyAccessPassword(" päss-✓", params)).resolves.toBe(false);
});

test("fingerprint change invalidates storage and revoke removes only access", async () => {
  const params = await makeAccessGateTestParams();
  const storage = memoryStorage();
  storage.setItem("unrelated", "kept");
  grantAccess(storage, params);
  expect(storage.getItem(ACCESS_STORAGE_KEY)).toBe(params.fingerprint);
  expect(isAccessGranted(storage, params)).toBe(true);
  expect(isAccessGranted(storage, { ...params, fingerprint: "0000000000000000" })).toBe(false);
  revokeAccess(storage);
  expect(isAccessGranted(storage, params)).toBe(false);
  expect(storage.getItem("unrelated")).toBe("kept");
});

test("production constants have the required PBKDF2 shape and fingerprint", async () => {
  expect(ACCESS_GATE.algorithm).toBe("PBKDF2");
  expect(ACCESS_GATE.hash).toBe("SHA-256");
  expect(ACCESS_GATE.iterations).toBeGreaterThanOrEqual(600000);
  expect(Buffer.from(ACCESS_GATE.saltBase64, "base64")).toHaveLength(16);
  const hash = Buffer.from(ACCESS_GATE.expectedHashBase64, "base64");
  expect(hash).toHaveLength(32);
  const fingerprint = Buffer.from(await webcrypto.subtle.digest("SHA-256", hash))
    .toString("hex")
    .slice(0, 16);
  expect(ACCESS_GATE.fingerprint).toBe(fingerprint);
});

test("production mode never enables the Playwright bypass or test params", () => {
  expect(shouldBypassAccessGate("", false)).toBe(false);
  expect(shouldBypassAccessGate("?access-gate-e2e=1", false)).toBe(false);
  expect(isAccessGateE2EMode("?access-gate-e2e=1", false)).toBe(false);
  expect(shouldBypassAccessGate("", true)).toBe(true);
  expect(isAccessGateE2EMode("?access-gate-e2e=1", true)).toBe(true);
});
