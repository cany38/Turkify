export interface AccessGateParams {
  algorithm: "PBKDF2";
  hash: "SHA-256";
  iterations: number;
  saltBase64: string;
  expectedHashBase64: string;
  fingerprint: string;
}

export interface AccessStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const ACCESS_STORAGE_KEY = "turkify:access:v1";
/** Set by the encrypted-UI loader after a correct password. */
export const UI_UNLOCK_STORAGE_KEY = "turkify:ui-unlocked:v1";

export function isUiUnlocked(storage: AccessStorage): boolean {
  return storage.getItem(UI_UNLOCK_STORAGE_KEY) === "1";
}

export const ACCESS_GATE: AccessGateParams = {
  algorithm: "PBKDF2",
  hash: "SHA-256",
  iterations: 600000,
  saltBase64: "vgFg1uEza+Ffg0ANDtFdNA==",
  expectedHashBase64: "sYEqnW3ePqJyuqSdRpYPxAKI4fBKw+ihioKcUotqZdw=",
  fingerprint: "89575e8011e506b5",
};

function bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.charCodeAt(index);
  }
  return output;
}

export async function verifyAccessPassword(
  input: string,
  params: AccessGateParams = ACCESS_GATE,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    encoder.encode(input.normalize("NFC")),
    params.algorithm,
    false,
    ["deriveBits"],
  );
  const derived = await globalThis.crypto.subtle.deriveBits(
    {
      name: params.algorithm,
      hash: params.hash,
      salt: bytes(params.saltBase64),
      iterations: params.iterations,
    },
    key,
    256,
  );
  const actual = new Uint8Array(derived);
  const expected = bytes(params.expectedHashBase64);
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= actual[index] ^ expected[index];
  }
  return difference === 0;
}

export function isAccessGranted(
  storage: AccessStorage,
  params: AccessGateParams = ACCESS_GATE,
): boolean {
  return storage.getItem(ACCESS_STORAGE_KEY) === params.fingerprint;
}

export function grantAccess(
  storage: AccessStorage,
  params: AccessGateParams = ACCESS_GATE,
): void {
  storage.setItem(ACCESS_STORAGE_KEY, params.fingerprint);
}

export function revokeAccess(storage: AccessStorage): void {
  storage.removeItem(ACCESS_STORAGE_KEY);
}

export function isAccessGateE2EMode(search: string, testBuild: boolean): boolean {
  return testBuild && new URLSearchParams(search).get("access-gate-e2e") === "1";
}

export function shouldBypassAccessGate(search: string, testBuild: boolean): boolean {
  return testBuild && !isAccessGateE2EMode(search, testBuild);
}
