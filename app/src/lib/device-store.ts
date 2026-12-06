import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { resolveDataDir } from "./data-dir";
import { withFileLock } from "./file-lock";
import {
  isValidPairingToken,
  normalizeDeviceUrl,
  sanitizeDeviceList,
  type DeviceRecord,
  type DeviceReachability,
} from "./devices";
import { API_CLIENT_HEADER, API_CLIENT_VALUE } from "./host-access";

/**
 * The device list lives on the server, next to the other settings, so every
 * browser that opens this device sees the same list - a phone does not have
 * to be told about the other computers by hand.
 *
 * Server side only: uses `fs`/`path`, must not enter the client bundle.
 */

export const DEVICE_STORE_FILE = ".turkify-devices.json";

export interface DeviceFile {
  devices: DeviceRecord[];
  /** Origin the user wants to come back to; empty means "this one". */
  mainUrl: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the parsed structure of a `.turkify-devices.json` file.
 * Protects pairing tokens and list entries from schema corruption.
 */
export function validateDeviceFile(value: unknown): { valid: boolean; data?: DeviceFile } {
  if (!isRecord(value)) return { valid: false };
  if (!Array.isArray(value.devices)) return { valid: false };
  const devices = sanitizeDeviceList(value.devices);
  const mainUrl = normalizeDeviceUrl(value.mainUrl) ?? "";
  return {
    valid: true,
    data: {
      devices,
      mainUrl: devices.some((d) => d.url === mainUrl) ? mainUrl : "",
    },
  };
}

export class InvalidDevicePayloadError extends Error {
  constructor() {
    super("Invalid device list payload");
    this.name = "InvalidDevicePayloadError";
  }
}

function configPath(): string {
  return path.join(resolveDataDir(), DEVICE_STORE_FILE);
}

export async function readDevices(): Promise<DeviceFile> {
  const target = configPath();
  const backup = `${target}.bak`;
  try {
    const raw = await fs.readFile(target, "utf8");
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (trimmed.length === 0) {
      throw new SyntaxError("0-byte devices file");
    }
    const parsed: unknown = JSON.parse(trimmed);
    const validated = validateDeviceFile(parsed);
    if (!validated.valid || !validated.data) {
      throw new SyntaxError("Invalid schema in devices file");
    }
    return validated.data;
  } catch (err) {
    // A missing file is an empty list. A read error is thrown so a transient
    // failure (EBUSY, EPERM) never wipes the stored pairing tokens.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { devices: [], mainUrl: "" };
    }
    if (err instanceof SyntaxError) {
      // Auto-recovery from .bak on corruption or schema failure
      try {
        const bakRaw = await fs.readFile(backup, "utf8");
        const bakTrimmed = bakRaw.replace(/^\uFEFF/, "").trim();
        if (bakTrimmed.length > 0) {
          const parsed: unknown = JSON.parse(bakTrimmed);
          const recovered = validateDeviceFile(parsed);
          if (recovered.valid && recovered.data) {
            console.warn("Bozuk cihaz dosyasi (.bak dosyasindan kurtarildi).");
            // Do not write the recovered backup over the target here.
            // A reader racing a successful PUT would clobber the new list
            // with the old backup, and a plain writeFile is not atomic.
            // The next writeDevices() pass repairs the file under the
            // write chain; until then the target stays untouched.
            return recovered.data;
          }
        }
      } catch {
        // backup missing or corrupt
      }
      return { devices: [], mainUrl: "" };
    }
    throw err;
  }
}

/**
 * Keeps the stored pairing token of every device the update names without one.
 *
 * The page never holds a token - `/api/devices` reports `hasToken` instead -
 * so the list it sends back after adding or removing a device carries none.
 * Taking that list as is wiped the tokens of every other device, and their
 * Transfer buttons locked up the moment a second device was added. A token in
 * the update (a freshly pasted pairing URL) still replaces the stored one.
 */
export function keepStoredTokens(next: DeviceRecord[], stored: DeviceRecord[]): DeviceRecord[] {
  if (!Array.isArray(stored)) return next;
  // Match by normalized origin only. The old id-first match let two
  // different devices whose lossy ids collided inherit each other's token,
  // and the token was then sent to the wrong machine.
  const tokensByUrl = new Map(
    stored
      .filter((d) => isValidPairingToken(d.token))
      .map((d) => [d.url, (d.token as string).trim()]),
  );
  return next.map((device) => {
    if (isValidPairingToken(device.token)) {
      return { ...device, token: device.token.trim() };
    }
    const token = tokensByUrl.get(device.url);
    return token ? { ...device, token } : device;
  });
}

// Kept on globalThis: a hot reload re-evaluates this module, and two chains
// would let overlapping writes race again.
const chainGlobal = globalThis as typeof globalThis & { __turkifyDeviceWriteChain?: Promise<unknown> };
chainGlobal.__turkifyDeviceWriteChain ??= Promise.resolve();

/**
 * One write at a time. Each pass reads the stored tokens before it writes, so
 * two overlapping passes could carry over a stale list; and on Windows two
 * renames onto the same file at once fail with EPERM even with unique temp
 * names.
 */
export function writeDevices(input: unknown): Promise<DeviceFile> {
  const run = (chainGlobal.__turkifyDeviceWriteChain ?? Promise.resolve()).then(() =>
    withFileLock(configPath(), "node", () => writeDevicesUnlocked(input)),
  );
  chainGlobal.__turkifyDeviceWriteChain = run.catch(() => undefined);
  return run;
}

async function writeDevicesUnlocked(input: unknown): Promise<DeviceFile> {
  const source = (input ?? {}) as Record<string, unknown>;
  if (!isRecord(input) || !Array.isArray(source.devices)) {
    throw new InvalidDevicePayloadError();
  }
  const devices = keepStoredTokens(sanitizeDeviceList(source.devices), (await readDevices()).devices);
  const mainUrl = normalizeDeviceUrl(source.mainUrl) ?? "";
  const payload: DeviceFile = {
    devices,
    // Pointing "main" at a device that is not in the list would strand the user.
    mainUrl: devices.some((d) => d.url === mainUrl) ? mainUrl : "",
  };
  const dir = resolveDataDir();
  await fs.mkdir(dir, { recursive: true });
  const target = configPath();
  const backup = `${target}.bak`;
  // Unique per write: two concurrent writers must not share a temp name,
  // or one's finally unlink drops the other's rename.
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(payload), "utf8");

    // Maintain .bak backup of existing file ONLY IF IT IS VALID and not corrupted
    try {
      const existing = await fs.readFile(target, "utf8");
      if (existing.trim().length > 0) {
        const parsedExisting = JSON.parse(existing.replace(/^\uFEFF/, ""));
        if (validateDeviceFile(parsedExisting).valid) {
          const bakTmp = `${backup}.tmp-${process.pid}-${randomUUID()}`;
          try {
            await fs.writeFile(bakTmp, existing, "utf8");
            await fs.rename(bakTmp, backup);
          } catch {
            // Keep the previous backup; the target is still committed below.
          } finally {
            // A failed rename must not leave a token-bearing temp file.
            await fs.unlink(bakTmp).catch(() => undefined);
          }
        }
      }
    } catch {
      // ignore
    }

    await fs.rename(temporary, target);

    // If no backup exists yet, keep initial valid backup
    try {
      const bakExists = await fs.stat(backup).then(() => true).catch(() => false);
      if (!bakExists) {
        await fs.writeFile(backup, JSON.stringify(payload), "utf8");
      }
    } catch {
      // ignore
    }
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
  return payload;
}

/**
 * Asks each device whether something is listening.
 *
 * The probe runs here rather than in the browser on purpose: a page served by
 * one device cannot fetch another device's API (different origin, and the
 * pairing gate refuses it). The server has no such limit.
 *
 * An unpaired device answers 403, which still proves it is up - so any reply
 * counts as online and only a transport failure counts as offline.
 */
export async function probeDevice(url: string, timeoutMs = 2500): Promise<DeviceReachability> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${url}/api/server`, {
      signal: controller.signal,
      cache: "no-store",
      redirect: "manual",
      headers: { [API_CLIENT_HEADER]: API_CLIENT_VALUE },
    });
    return response.status >= 0 ? "online" : "offline";
  } catch {
    return "offline";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a device entry points at this very machine.
 *
 * The request's own origin is not enough: someone sitting at the computer
 * usually opens `localhost`, while the entry in the list is the LAN address
 * the phones use. Both are the same machine, and showing it as a separate
 * "online" device rather than "you are here" would invite switching to
 * yourself.
 */
export function isThisMachine(deviceUrl: string, port: number): boolean {
  let host: string;
  let devicePort: number;
  try {
    const parsed = new URL(deviceUrl);
    host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    devicePort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return false;
  }
  if (devicePort !== port) return false;
  if (host === "localhost" || host === "::1" || host.endsWith(".localhost")) return true;
  if (/^127\.(\d{1,3}\.){2}\d{1,3}$/.test(host)) return true;
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.address.toLowerCase() === host) return true;
      }
    }
  } catch {
    // Interface enumeration is best effort; the origin check still applies.
  }
  return false;
}
