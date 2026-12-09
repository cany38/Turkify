import { pbkdf2Sync, webcrypto } from "node:crypto";

import { expect, test } from "@playwright/test";

import {
  ACCESS_GATE,
  ACCESS_STORAGE_KEY,
  grantAccess,
  isAccessGateE2EMode,
  isAccessGranted,
  isNativeUiUnlocked,
  revokeAccess,
  shouldBypassAccessGate,
  verifyAccessPassword,
  type AccessGateParams,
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

function nodePbkdf2Base64(input: string, params: AccessGateParams): string {
  return pbkdf2Sync(
    Buffer.from(input.normalize("NFC"), "utf8"),
    Buffer.from(params.saltBase64, "base64"),
    params.iterations,
    32,
    "sha256",
  ).toString("base64");
}

async function withCryptoValue<T>(value: unknown, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value, configurable: true });
  try {
    return await run();
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, "crypto", descriptor);
    } else {
      Reflect.deleteProperty(globalThis, "crypto");
    }
  }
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

test("PBKDF2 fallback matches WebCrypto when subtle is unavailable", async () => {
  const params = await makeAccessGateTestParams();
  for (const cryptoValue of [undefined, {}]) {
    await withCryptoValue(cryptoValue, async () => {
      await expect(verifyAccessPassword("test-pass-123", params)).resolves.toBe(true);
      await expect(verifyAccessPassword("test-pass-123 ", params)).resolves.toBe(false);
      await expect(verifyAccessPassword("wrong-pass-456", params)).resolves.toBe(false);
    });
  }
});

test("PBKDF2 fallback keeps NFC normalization and does not trim", async () => {
  const params = await makeAccessGateTestParams("päss-✓");
  await withCryptoValue(undefined, async () => {
    await expect(verifyAccessPassword("pa\u0308ss-✓", params)).resolves.toBe(true);
    await expect(verifyAccessPassword(" päss-✓", params)).resolves.toBe(false);
  });
});

test("PBKDF2 fallback matches Node with the production parameters", async () => {
  test.setTimeout(60_000);
  const validPassword = "fallback-valid-pass";
  const wrongPassword = "fallback-wrong-pass";
  const validParams = {
    ...ACCESS_GATE,
    expectedHashBase64: nodePbkdf2Base64(validPassword, ACCESS_GATE),
  };
  const wrongParams = {
    ...ACCESS_GATE,
    expectedHashBase64: nodePbkdf2Base64(wrongPassword, ACCESS_GATE),
  };
  await withCryptoValue(undefined, async () => {
    await expect(verifyAccessPassword(validPassword, validParams)).resolves.toBe(true);
    await expect(verifyAccessPassword(wrongPassword, validParams)).resolves.toBe(false);
    await expect(verifyAccessPassword(wrongPassword, wrongParams)).resolves.toBe(true);
  });
});

test("a Keychain-unlocked native vault skips the web password screen", async () => {
  await expect(isNativeUiUnlocked({
    status: async () => JSON.stringify({ locked: false, version: "1.6.5" }),
  })).resolves.toBe(true);
  // A synchronous (Android-shaped) bridge answers the same way.
  await expect(isNativeUiUnlocked({
    status: () => ({ locked: false, version: "1.6.5" }),
  })).resolves.toBe(true);
});

test("a locked or broken native vault never bypasses the gate", async () => {
  await expect(isNativeUiUnlocked({
    status: async () => JSON.stringify({ locked: true }),
  })).resolves.toBe(false);
  await expect(isNativeUiUnlocked(null)).resolves.toBe(false);
  await expect(isNativeUiUnlocked(undefined)).resolves.toBe(false);
  await expect(isNativeUiUnlocked({})).resolves.toBe(false);
  await expect(isNativeUiUnlocked({ status: "not-a-function" })).resolves.toBe(false);
  // A malformed answer must not throw the gate into a permanent splash.
  await expect(isNativeUiUnlocked({ status: async () => "not json" })).resolves.toBe(false);
  await expect(isNativeUiUnlocked({
    status: async () => {
      throw new Error("bridge gone");
    },
  })).resolves.toBe(false);
  // locked must be exactly false, not merely falsy.
  await expect(isNativeUiUnlocked({ status: () => ({ locked: "false" }) })).resolves.toBe(false);
  await expect(isNativeUiUnlocked({ status: () => ({ locked: 0 }) })).resolves.toBe(false);
});

test("a wedged native bridge times out instead of holding the splash screen", async () => {
  const started = Date.now();
  await expect(isNativeUiUnlocked({ status: () => new Promise(() => {}) }, 60)).resolves.toBe(false);
  expect(Date.now() - started).toBeLessThan(2_000);
});