import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { resolveDataDir } from "./data-dir";
import {
  normalizeDeviceUrl,
  sanitizeDeviceList,
  type DeviceRecord,
  type DeviceReachability,
} from "./devices";

/**
 * The device list lives on the server, next to the other settings, so every
 * browser that opens this device sees the same list - a phone does not have
 * to be told about the other computers by hand.
 *
 * Server side only: uses `fs`/`path`, must not enter the client bundle.
 */

export const DEVICE_STORE_FILE = ".turkify-devices.json";

interface DeviceFile {
  devices: DeviceRecord[];
  /** Origin the user wants to come back to; empty means "this one". */
  mainUrl: string;
}

function configPath(): string {
  return path.join(resolveDataDir(), DEVICE_STORE_FILE);
}

export async function readDevices(): Promise<DeviceFile> {
  try {
    const raw = await fs.readFile(configPath(), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
    return {
      devices: sanitizeDeviceList(parsed.devices),
      mainUrl: normalizeDeviceUrl(parsed.mainUrl) ?? "",
    };
  } catch (err) {
    // A missing file is an empty list. A read error is thrown so a transient
    // failure (EBUSY, EPERM) never wipes the stored pairing tokens.
    // A corrupt file holds nothing recoverable and must stay replaceable.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT" || err instanceof SyntaxError) {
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
  const tokens = new Map(stored.filter((d) => d.token).map((d) => [d.url, d.token as string]));
  return next.map((device) => {
    if (device.token) return device;
    const token = tokens.get(device.url);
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
  const run = (chainGlobal.__turkifyDeviceWriteChain ?? Promise.resolve()).then(() => writeDevicesUnlocked(input));
  chainGlobal.__turkifyDeviceWriteChain = run.catch(() => undefined);
  return run;
}

async function writeDevicesUnlocked(input: unknown): Promise<DeviceFile> {
  const source = (input ?? {}) as Record<string, unknown>;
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
  // Unique per write: two concurrent writers must not share a temp name,
  // or one's finally unlink drops the other's rename.
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(payload), "utf8");
    await fs.rename(temporary, target);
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
