import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

/**
 * W1-06-A03: refreshing `.turkify-devices.json.bak` used to fail silently. The
 * new list was committed anyway, so the backup fell two generations behind and
 * a later corrupt target restored a stale device list (and stale tokens).
 * A failed backup write or rename must now refuse the save and leave target
 * and backup exactly as they were.
 */

const previousDataDir = process.env.TURKIFY_DATA_DIR;
const STORE_NAME = ".turkify-devices.json";
let dataDir = "";

test.beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-device-backup-"));
  process.env.TURKIFY_DATA_DIR = dataDir;
});

test.afterAll(async () => {
  if (previousDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
  else process.env.TURKIFY_DATA_DIR = previousDataDir;
  await fs.rm(dataDir, { recursive: true, force: true });
});

const target = () => path.join(dataDir, STORE_NAME);
const backup = () => `${target()}.bak`;

function list(...urls: string[]) {
  return {
    devices: urls.map((url, index) => ({
      id: `d${index}`,
      name: `Cihaz ${index}`,
      url,
      token: String(index + 1).repeat(64).slice(0, 64),
    })),
  };
}

async function urlsIn(file: string): Promise<string[]> {
  const parsed = JSON.parse(await fs.readFile(file, "utf8")) as { devices: { url: string }[] };
  return parsed.devices.map((device) => device.url);
}

async function seedTwoGenerations(): Promise<void> {
  await fs.rm(target(), { force: true });
  await fs.rm(backup(), { force: true });
  const { writeDevices } = await import("../src/lib/device-store");
  await writeDevices(list("http://192.168.1.10:3400"));
  await writeDevices(list("http://192.168.1.20:3400"));
  expect(await urlsIn(target())).toEqual(["http://192.168.1.20:3400"]);
  expect(await urlsIn(backup())).toEqual(["http://192.168.1.10:3400"]);
}

async function withInjected<K extends "writeFile" | "rename">(
  name: K,
  shouldFail: (args: unknown[]) => boolean,
  run: () => Promise<void>,
): Promise<number> {
  const real = fs[name] as (...args: unknown[]) => Promise<unknown>;
  let hits = 0;
  (fs as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
    if (shouldFail(args)) {
      hits += 1;
      const error: NodeJS.ErrnoException = new Error(`EIO: injected ${name}`);
      error.code = "EIO";
      throw error;
    }
    return real(...args);
  };
  try {
    await run();
  } finally {
    (fs as unknown as Record<string, unknown>)[name] = real;
  }
  return hits;
}

async function expectRefusedAndUntouched(run: () => Promise<unknown>): Promise<void> {
  const { DeviceBackupError } = await import("../src/lib/device-store");
  let failure: unknown = null;
  try {
    await run();
  } catch (error) {
    failure = error;
  }
  expect(failure, "the save went through although the backup failed").toBeInstanceOf(DeviceBackupError);
  // The new list was not committed over a stale backup.
  expect(await urlsIn(target())).toEqual(["http://192.168.1.20:3400"]);
  expect(await urlsIn(backup())).toEqual(["http://192.168.1.10:3400"]);
  expect((await fs.readdir(dataDir)).filter((file) => file.includes(".tmp-"))).toEqual([]);
}

test("a failing backup write refuses the save and keeps target and backup", async () => {
  await seedTwoGenerations();
  const { writeDevices } = await import("../src/lib/device-store");
  const hits = await withInjected(
    "writeFile",
    ([file]) => String(file).includes(`${STORE_NAME}.bak.tmp-`),
    () => expectRefusedAndUntouched(() => writeDevices(list("http://192.168.1.30:3400"))),
  );
  expect(hits).toBe(1);
});

test("a failing backup rename refuses the save and keeps target and backup", async () => {
  await seedTwoGenerations();
  const { writeDevices } = await import("../src/lib/device-store");
  const hits = await withInjected(
    "rename",
    ([, destination]) => path.resolve(String(destination)) === path.resolve(backup()),
    () => expectRefusedAndUntouched(() => writeDevices(list("http://192.168.1.30:3400"))),
  );
  expect(hits).toBe(1);
});

test("after a refused save the next one commits with a one-generation backup", async () => {
  await seedTwoGenerations();
  const { readDevices, writeDevices } = await import("../src/lib/device-store");
  await withInjected(
    "rename",
    ([, destination]) => path.resolve(String(destination)) === path.resolve(backup()),
    async () => {
      await writeDevices(list("http://192.168.1.30:3400")).catch(() => undefined);
    },
  );

  await writeDevices(list("http://192.168.1.40:3400"));
  expect(await urlsIn(target())).toEqual(["http://192.168.1.40:3400"]);
  expect(await urlsIn(backup())).toEqual(["http://192.168.1.20:3400"]);

  // Recovery from a corrupt target restores the previous generation only.
  await fs.writeFile(target(), "{broken");
  expect((await readDevices()).devices.map((device) => device.url)).toEqual([
    "http://192.168.1.20:3400",
  ]);
});

test("PUT /api/devices reports a backup failure instead of answering 200", async () => {
  await seedTwoGenerations();
  const { PUT } = await import("../src/app/api/devices/route");
  const request = {
    headers: new Headers({ host: "localhost:3400" }),
    cookies: { get: () => undefined },
    json: async () => list("http://192.168.1.30:3400"),
  } as unknown as Parameters<typeof PUT>[0];

  const outcome: { status: number | null; threw: boolean } = { status: null, threw: false };
  await withInjected(
    "writeFile",
    ([file]) => String(file).includes(`${STORE_NAME}.bak.tmp-`),
    async () => {
      try {
        const response = await PUT(request);
        outcome.status = response.status;
      } catch {
        outcome.threw = true;
      }
    },
  );
  expect(outcome.threw || (outcome.status !== null && outcome.status >= 500)).toBe(true);
  expect(await urlsIn(target())).toEqual(["http://192.168.1.20:3400"]);
});
