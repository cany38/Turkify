import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

const previousDataDir = process.env.TURKIFY_DATA_DIR;
const STORE_NAME = ".turkify-devices.json";

let dataDir = "";

test.beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-device-recovery-"));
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

async function seedPairedDevices(): Promise<void> {
  const { writeDevices } = await import("../src/lib/device-store");
  await writeDevices({
    devices: [
      { id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) },
      { id: "b", name: "Phone", url: "http://192.168.1.40:3401", token: "b".repeat(64) },
    ],
  });
}

test("recovery reads the backup without writing over the target", async () => {
  const { readDevices } = await import("../src/lib/device-store");
  await fs.writeFile(storeFile(), "{broken", "utf8");
  await fs.writeFile(
    `${storeFile()}.bak`,
    JSON.stringify({
      devices: [
        { id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) },
      ],
      mainUrl: "",
    }),
    "utf8",
  );

  const realWrite = fs.writeFile;
  let writes = 0;
  (fs as { writeFile: unknown }).writeFile = async (...args: unknown[]) => {
    writes += 1;
    return (realWrite as (...inner: unknown[]) => Promise<unknown>)(...args);
  };
  let recovered: Awaited<ReturnType<typeof readDevices>>;
  try {
    recovered = await readDevices();
  } finally {
    (fs as { writeFile: unknown }).writeFile = realWrite;
  }

  expect(recovered.devices).toHaveLength(1);
  expect(recovered.devices[0].token).toBe("a".repeat(64));
  expect(writes, "the read path must not write the recovered backup").toBe(0);
  expect(await fs.readFile(storeFile(), "utf8")).toBe("{broken");
});

test("a malformed save payload is refused without touching the store", async () => {
  const { InvalidDevicePayloadError, writeDevices } = await import("../src/lib/device-store");
  await seedPairedDevices();
  const before = await fs.readFile(storeFile(), "utf8");

  for (const bad of [{}, null, [], { devices: null }, { devices: "x" }]) {
    let failure: unknown = null;
    try {
      await writeDevices(bad);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(InvalidDevicePayloadError);
  }

  expect(await fs.readFile(storeFile(), "utf8")).toBe(before);
});

test("a failed backup rename refuses the save and leaves no token-bearing temp file", async () => {
  const { DeviceBackupError, writeDevices } = await import("../src/lib/device-store");
  await seedPairedDevices();
  const realRename = fs.rename;
  (fs as { rename: unknown }).rename = async (from: unknown, to: unknown) => {
    if (String(from).includes(".bak.tmp-")) {
      const error: NodeJS.ErrnoException = new Error("EPERM: injected");
      error.code = "EPERM";
      throw error;
    }
    return (realRename as (...inner: unknown[]) => Promise<unknown>)(from, to);
  };
  let failure: unknown = null;
  try {
    await writeDevices({
      devices: [{ id: "a", name: "PC", url: "http://192.168.1.29:3400", token: "a".repeat(64) }],
    });
  } catch (error) {
    failure = error;
  } finally {
    (fs as { rename: unknown }).rename = realRename;
  }
  // W1-06-A03: committing over a backup that could not be refreshed would
  // leave a stale, restorable `.bak`; the save is refused instead.
  expect(failure).toBeInstanceOf(DeviceBackupError);

  expect(
    (await fs.readdir(dataDir)).filter((name) => name.includes(".bak.tmp-")),
    "a token-bearing backup temp file was left behind",
  ).toEqual([]);
});