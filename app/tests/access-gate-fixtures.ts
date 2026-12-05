import { webcrypto } from "node:crypto";

import type { AccessGateParams } from "../src/lib/access-gate";

export const TEST_ACCESS_PASSWORD = "test-pass-123";

export async function makeAccessGateTestParams(
  password = TEST_ACCESS_PASSWORD,
  iterations = 1000,
): Promise<AccessGateParams> {
  const salt = new Uint8Array(16);
  for (let index = 0; index < salt.length; index += 1) salt[index] = index + 1;
  const key = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password.normalize("NFC")),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await webcrypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  const hash = Buffer.from(derived);
  const fingerprint = Buffer.from(await webcrypto.subtle.digest("SHA-256", hash))
    .toString("hex")
    .slice(0, 16);
  return {
    algorithm: "PBKDF2",
    hash: "SHA-256",
    iterations,
    saltBase64: Buffer.from(salt).toString("base64"),
    expectedHashBase64: hash.toString("base64"),
    fingerprint,
  };
}
