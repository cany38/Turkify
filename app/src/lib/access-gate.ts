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

/**
 * The iOS shell opens the encrypted UI with its Keychain-backed vault before
 * React starts, so the web access gate must not ask for the password a second
 * time. Only an explicit `locked: false` answer counts: a missing, broken or
 * web-only bridge keeps the normal gate.
 *
 * Unlike Android's synchronous JavascriptInterface, the iOS bridge
 * (`WKScriptMessageHandlerWithReply`) answers with a promise, so this has to
 * be awaited. The timeout keeps a wedged bridge from holding the app on the
 * splash screen; it is generous because a false negative would show the
 * password screen the fix exists to remove.
 */
export async function isNativeUiUnlocked(
  nativeUi: unknown,
  timeoutMs = 5000,
): Promise<boolean> {
  try {
    const status = (nativeUi as { status?: unknown } | null)?.status;
    if (typeof status !== "function") return false;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, timeoutMs));
    });
    let raw: unknown;
    try {
      raw = await Promise.race([
        Promise.resolve((status as () => unknown).call(nativeUi)),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { locked?: unknown }).locked === false
    );
  } catch {
    return false;
  }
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

// LAN HTTP is not a secure context, so `crypto.subtle` is missing there even
// though the password gate still needs PBKDF2-HMAC-SHA256. This fallback is
// only used when WebCrypto is unavailable; secure contexts keep using it.
const SHA256_INITIAL_STATE = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SHA256_ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotateRight(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

// Synchronous SHA-256 never interleaves, so one scratch buffer is safe.
const SHA256_WORDS = new Uint32Array(64);

function compressSha256(state: Uint32Array, block: Uint8Array, offset: number): void {
  const words = SHA256_WORDS;
  for (let index = 0; index < 16; index += 1) {
    const at = offset + index * 4;
    words[index] = (
      (block[at] << 24) |
      (block[at + 1] << 16) |
      (block[at + 2] << 8) |
      block[at + 3]
    ) >>> 0;
  }
  for (let index = 16; index < 64; index += 1) {
    const previous = words[index - 15];
    const recent = words[index - 2];
    const sigma0 = rotateRight(previous, 7) ^ rotateRight(previous, 18) ^ (previous >>> 3);
    const sigma1 = rotateRight(recent, 17) ^ rotateRight(recent, 19) ^ (recent >>> 10);
    words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];
  let e = state[4];
  let f = state[5];
  let g = state[6];
  let h = state[7];

  for (let index = 0; index < 64; index += 1) {
    const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
    const choose = (e & f) ^ (~e & g);
    const temp1 = (h + sum1 + choose + SHA256_ROUND_CONSTANTS[index] + words[index]) >>> 0;
    const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (sum0 + majority) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

/** Hash `data` starting from a state that already consumed `prefixBytes`. */
function sha256FromState(
  initialState: Uint32Array,
  prefixBytes: number,
  data: Uint8Array,
): Uint8Array {
  const state = new Uint32Array(initialState);
  const paddedLength = Math.max(64, Math.ceil((data.length + 9) / 64) * 64);
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const totalBytes = prefixBytes + data.length;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(totalBytes / 0x20000000));
  view.setUint32(paddedLength - 4, (totalBytes * 8) >>> 0);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    compressSha256(state, padded, offset);
  }
  const output = new Uint8Array(32);
  const outputView = new DataView(output.buffer);
  for (let index = 0; index < 8; index += 1) {
    outputView.setUint32(index * 4, state[index]);
  }
  return output;
}

function sha256(data: Uint8Array): Uint8Array {
  return sha256FromState(SHA256_INITIAL_STATE, 0, data);
}

interface HmacSha256States {
  inner: Uint32Array;
  outer: Uint32Array;
}

function hmacSha256States(key: Uint8Array): HmacSha256States {
  const keyBlock = new Uint8Array(64);
  keyBlock.set(key.length > 64 ? sha256(key) : key);
  const innerPad = new Uint8Array(64);
  const outerPad = new Uint8Array(64);
  for (let index = 0; index < 64; index += 1) {
    innerPad[index] = keyBlock[index] ^ 0x36;
    outerPad[index] = keyBlock[index] ^ 0x5c;
  }
  const inner = new Uint32Array(SHA256_INITIAL_STATE);
  const outer = new Uint32Array(SHA256_INITIAL_STATE);
  compressSha256(inner, innerPad, 0);
  compressSha256(outer, outerPad, 0);
  return { inner, outer };
}

const HMAC_INNER_BLOCK = new Uint8Array(64);
const HMAC_OUTER_BLOCK = new Uint8Array(64);
const HMAC_INNER_STATE = new Uint32Array(8);
const HMAC_OUTER_STATE = new Uint32Array(8);
const HMAC_INNER_DIGEST = new Uint8Array(32);
// The outer HMAC input is always one 32-byte inner digest.
HMAC_OUTER_BLOCK[32] = 0x80;
writeUint32BE(HMAC_OUTER_BLOCK, 60, (64 + 32) * 8);

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function stateToBytes(state: Uint32Array, output: Uint8Array): void {
  for (let index = 0; index < 8; index += 1) {
    const word = state[index];
    output[index * 4] = (word >>> 24) & 0xff;
    output[index * 4 + 1] = (word >>> 16) & 0xff;
    output[index * 4 + 2] = (word >>> 8) & 0xff;
    output[index * 4 + 3] = word & 0xff;
  }
}

function hmacSha256Into(
  states: HmacSha256States,
  data: Uint8Array,
  output: Uint8Array,
): void {
  if (data.length > 55) {
    // Unusual salt sizes: keep the generic path correct.
    const inner = sha256FromState(states.inner, 64, data);
    output.set(sha256FromState(states.outer, 64, inner));
    return;
  }
  const block = HMAC_INNER_BLOCK;
  block.fill(0);
  block.set(data);
  block[data.length] = 0x80;
  writeUint32BE(block, 60, (64 + data.length) * 8);
  const innerState = HMAC_INNER_STATE;
  innerState.set(states.inner);
  compressSha256(innerState, block, 0);
  stateToBytes(innerState, HMAC_INNER_DIGEST);

  HMAC_OUTER_BLOCK.set(HMAC_INNER_DIGEST, 0);
  const outerState = HMAC_OUTER_STATE;
  outerState.set(states.outer);
  compressSha256(outerState, HMAC_OUTER_BLOCK, 0);
  stateToBytes(outerState, output);
}

function pbkdf2HmacSha256(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  length: number,
): Uint8Array {
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new RangeError("PBKDF2 iterations must be a positive integer");
  }
  const hmac = hmacSha256States(password);
  const blockCount = Math.ceil(length / 32);
  const output = new Uint8Array(blockCount * 32);
  const blockInput = new Uint8Array(salt.length + 4);
  blockInput.set(salt);
  let u = new Uint8Array(32);
  let next = new Uint8Array(32);
  for (let block = 1; block <= blockCount; block += 1) {
    blockInput[salt.length] = (block >>> 24) & 0xff;
    blockInput[salt.length + 1] = (block >>> 16) & 0xff;
    blockInput[salt.length + 2] = (block >>> 8) & 0xff;
    blockInput[salt.length + 3] = block & 0xff;
    hmacSha256Into(hmac, blockInput, u);
    const accumulator = new Uint8Array(u);
    for (let iteration = 1; iteration < iterations; iteration += 1) {
      hmacSha256Into(hmac, u, next);
      for (let index = 0; index < 32; index += 1) {
        accumulator[index] ^= next[index];
      }
      const swap = u;
      u = next;
      next = swap;
    }
    output.set(accumulator, (block - 1) * 32);
  }
  return output.slice(0, length);
}

function webCryptoSubtle(): SubtleCrypto | null {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (
      !subtle ||
      typeof subtle.importKey !== "function" ||
      typeof subtle.deriveBits !== "function"
    ) {
      return null;
    }
    return subtle;
  } catch {
    return null;
  }
}

export async function verifyAccessPassword(
  input: string,
  params: AccessGateParams = ACCESS_GATE,
): Promise<boolean> {
  const password = new TextEncoder().encode(input.normalize("NFC"));
  const expected = bytes(params.expectedHashBase64);
  const subtle = webCryptoSubtle();
  let actual: Uint8Array;
  if (subtle) {
    const key = await subtle.importKey("raw", password, params.algorithm, false, ["deriveBits"]);
    const derived = await subtle.deriveBits(
      {
        name: params.algorithm,
        hash: params.hash,
        salt: bytes(params.saltBase64),
        iterations: params.iterations,
      },
      key,
      256,
    );
    actual = new Uint8Array(derived);
  } else {
    actual = pbkdf2HmacSha256(
      password,
      bytes(params.saltBase64),
      params.iterations,
      256 / 8,
    );
  }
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
