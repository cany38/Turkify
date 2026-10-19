import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

/**
 * How `.turkify-devices.json` is saved.
 *
 * The file holds the pairing token of every device on the network, and a token
 * is the only proof of a pairing: the page never holds one - `/api/devices`
 * reports `hasToken` instead - so a lost token means pairing that device again
 * by hand. Two ways it used to be lost:
 *
 * - two saves in the same moment shared one temporary name (`.tmp-<pid>`), so
 *   one's cleanup unlinked the file the other was about to rename and the
 *   second save died with EPERM/ENOENT;
 * - a store file that could not be read (antivirus, OneDrive, an indexer
 *   holding the handle) was read as an empty list, so `keepStoredTokens`
 *   carried nothing over and every stored token was written out gone.
 *
 * Runs against a throwaway data folder; the user's own device list is untouched.
 */

const previousDataDir = process.env.TURKIFY_DATA_DIR;
const STORE_NAME = ".turkify-devices.json";

let dataDir = "";

test.beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-device-store-"));
  process.env.TURKIFY_DATA_DIR = dataDir;
});

test.afterAll(async () => {
  if (previousDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
  else process.env.TURKIFY_DATA_DIR = previousDataDir;
  await fs.rm(dataDir, { recursive: true, force: true });
});

function storeFile(): string {
  return path.join(dataDir, STORE_NAME);
}

async function readStore(): Promise<{ devices: { url: string; token?: string }[]; mainUrl: string }> {
  return JSON.parse(await fs.readFile(storeFile(), "utf8"));
}

/** A device list as the settings page sends it: entries without any token. */
function pageSends(...urls: string[]): { devices: { id: string; name: string; url: string }[] } {
  return {
    devices: urls.map((url, index) => ({ id: `p${index}`, name: `Cihaz ${index}`, url })),
  };
}

async function seedPairedDevices(): Promise<void> {
  const { writeDevices } = await import("../src/lib/device-store");
  await writeDevices({
    devices: [
      { id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) },
      { id: "b", name: "Phone", url: "http://192.168.1.40:3401", token: "b".repeat(64) },
    ],
  });
}

/** Runs `run` with one `fs.readFile` of the store file failing, and counts the hits. */
async function withOneReadFailure(code: string, run: () => Promise<void>): Promise<number> {
  const real = fs.readFile;
  const target = path.resolve(storeFile());
  let failures = 0;
  (fs as { readFile: unknown }).readFile = async (file: unknown, ...rest: unknown[]) => {
    if (failures === 0 && path.resolve(String(file)) === target) {
      failures += 1;
      const error: NodeJS.ErrnoException = new Error(`${code}: injected, open '${String(file)}'`);
      error.code = code;
      throw error;
    }
    return (real as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
  };
  try {
    await run();
  } finally {
    (fs as { readFile: unknown }).readFile = real;
  }
  return failures;
}

/** The temporary names every save wrote through, in the order they were used. */
async function withTempNameRecorder(run: () => Promise<void>): Promise<string[]> {
  const real = fs.writeFile;
  const names: string[] = [];
  (fs as { writeFile: unknown }).writeFile = async (file: unknown, ...rest: unknown[]) => {
    const name = String(file);
    if (name.includes(`${STORE_NAME}.tmp-`)) names.push(name);
    return (real as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
  };
  try {
    await run();
  } finally {
    (fs as { writeFile: unknown }).writeFile = real;
  }
  return names;
}

test("each save writes through a temporary name of its own", async () => {
  const { writeDevices } = await import("../src/lib/device-store");

  const names = await withTempNameRecorder(async () => {
    await Promise.all([
      writeDevices({
        devices: [{ id: "a", name: "PC", url: "192.168.1.29:3400", token: "a".repeat(64) }],
      }),
      writeDevices({
        devices: [{ id: "b", name: "Phone", url: "192.168.1.40:3401", token: "b".repeat(64) }],
      }),
    ]);
  });

  expect(names, "both saves should have written a temporary file").toHaveLength(2);
  // The pid is the same for both, so only something per-save keeps them apart.
  expect(new Set(names).size, `both saves shared one temporary name: ${names.join(" , ")}`).toBe(2);
});

test("two saves at the same moment never fight over the store file", async () => {
  const { writeDevices } = await import("../src/lib/device-store");

  for (let round = 0; round < 40; round += 1) {
    const results = await Promise.allSettled([
      writeDevices({
        devices: [{ id: "a", name: "PC", url: "192.168.1.29:3400", token: "a".repeat(64) }],
      }),
      writeDevices({
        devices: [{ id: "b", name: "Phone", url: "192.168.1.40:3401", token: "b".repeat(64) }],
      }),
    ]);
    const refused = results
      .filter((result) => result.status === "rejected")
      .map((result) => String((result as PromiseRejectedResult).reason));
    expect(refused, `round ${round}: a save running beside the other one was refused`).toEqual([]);
  }

  expect(
    (await fs.readdir(dataDir)).filter((name) => name.includes(".tmp-")),
    "a temporary file was left behind",
  ).toEqual([]);

  const stored = await readStore();
  expect(stored.devices).toHaveLength(1);
  expect(stored.devices[0].token, "the device that won the race lost its token").toBeTruthy();
});

test("a store file that cannot be read refuses the save instead of dropping every token", async () => {
  const { writeDevices } = await import("../src/lib/device-store");
  await seedPairedDevices();

  // A holder, not a `let`: the assignment happens inside the injection's
  // callback, which the type checker does not follow.
  const save: { refused: NodeJS.ErrnoException | null } = { refused: null };
  const injected = await withOneReadFailure("EBUSY", async () => {
    try {
      await writeDevices(pageSends("http://192.168.1.29:3400", "http://192.168.1.40:3401"));
    } catch (error) {
      save.refused = error as NodeJS.ErrnoException;
    }
  });

  expect(injected, "the injected read failure never happened").toBe(1);
  expect(save.refused?.code, "the save went through on an unreadable store file").toBe("EBUSY");

  const stored = await readStore();
  expect(stored.devices.map((device) => device.url)).toEqual([
    "http://192.168.1.29:3400",
    "http://192.168.1.40:3401",
  ]);
  expect(stored.devices.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64)]);
});

test("a store file that is simply not there yet is an empty list, not a failure", async () => {
  await fs.rm(storeFile(), { force: true });
  const { readDevices } = await import("../src/lib/device-store");

  expect(await readDevices()).toEqual({ devices: [], mainUrl: "" });
});

test("an ordinary save carries the stored tokens into the new list", async () => {
  const { readDevices, writeDevices } = await import("../src/lib/device-store");
  await seedPairedDevices();

  // Adding a third device from the page: two known ones keep their pairings.
  await writeDevices(
    pageSends("http://192.168.1.29:3400", "http://192.168.1.40:3401", "http://192.168.1.50:3401"),
  );

  const stored = await readStore();
  expect(stored.devices.map((device) => device.url)).toEqual([
    "http://192.168.1.29:3400",
    "http://192.168.1.40:3401",
    "http://192.168.1.50:3401",
  ]);
  expect(stored.devices.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64), undefined]);

  const reloaded = await readDevices();
  expect(reloaded.devices[0].token).toBe("a".repeat(64));
  expect(reloaded.devices[2].token).toBeUndefined();
});

test("PUT /api/devices fails the save instead of reporting a list it cannot keep", async () => {
  const { PUT } = await import("../src/app/api/devices/route");
  await seedPairedDevices();

  // The launcher is not in LAN mode here, so the host-only gate lets it past.
  const request = {
    headers: new Headers({ host: "localhost:3400" }),
    cookies: { get: () => undefined },
    json: async () => pageSends("http://192.168.1.29:3400", "http://192.168.1.40:3401"),
  } as unknown as Parameters<typeof PUT>[0];

  const attempt: { answered: unknown; failure: NodeJS.ErrnoException | null } = {
    answered: undefined,
    failure: null,
  };
  const injected = await withOneReadFailure("EPERM", async () => {
    try {
      attempt.answered = await PUT(request);
    } catch (error) {
      attempt.failure = error as NodeJS.ErrnoException;
    }
  });

  expect(injected, "the injected read failure never happened").toBe(1);
  // A refused save is what Next turns into a 500; answering 200 would report a
  // list whose tokens had just been thrown away.
  expect(attempt.answered, "the route answered as if the save had worked").toBeUndefined();
  expect(attempt.failure?.code).toBe("EPERM");

  const stored = await readStore();
  expect(stored.devices.map((device) => device.token)).toEqual(["a".repeat(64), "b".repeat(64)]);
});