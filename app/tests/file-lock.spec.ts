import { test, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  acquireFileLock,
  releaseFileLock,
  withFileLock,
  type FileLockOwner,
} from "../src/lib/file-lock";
import { withLibraryLock, readLibraryRecord } from "../src/lib/library-store";
import { withTrackMetaLock, updateTrackMetaEntry } from "../src/lib/track-meta";

const roots: string[] = [];

async function fixtureRoot(): Promise<string> {
  const root = path.join(process.cwd(), "test-results", `file-lock-${process.pid}-${randomUUID()}`);
  await fs.mkdir(root, { recursive: true });
  roots.push(root);
  return root;
}

function record(owner: FileLockOwner, acquiredAt: number, pid = process.pid, token?: string) {
  return JSON.stringify({ pid, owner, acquiredAt, ...(token ? { token } : {}) });
}

test.afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

test("dead-owner locks are reclaimed", async () => {
  const root = await fixtureRoot();
  const target = path.join(root, "library.json");
  const lockPath = `${target}.lock`;
  await fs.writeFile(lockPath, record("node", Date.now() - 31_000, 0xffffffff));
  const stale = await acquireFileLock(target, "rust", 100);
  const stored = JSON.parse(await fs.readFile(lockPath, "utf8"));
  expect(stored.owner).toBe("rust");
  expect(stored.token).toEqual(expect.any(String));
  expect(stored.processStart).toEqual(expect.any(Number));
  await releaseFileLock(stale);

  await fs.writeFile(lockPath, record("node", Date.now(), 0xffffffff));
  const dead = await acquireFileLock(target, "node", 100);
  await releaseFileLock(dead);
  await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("a live owner's old lock is never stolen", async () => {
  const root = await fixtureRoot();
  const target = path.join(root, "library.json");
  const lockPath = `${target}.lock`;
  const token = randomUUID();
  await fs.writeFile(lockPath, record("node", Date.now() - 31_000, process.pid, token));

  await expect(acquireFileLock(target, "rust", 80)).rejects.toMatchObject({
    code: "FILE_LOCK_TIMEOUT",
  });
  expect(JSON.parse(await fs.readFile(lockPath, "utf8")).token).toBe(token);
});

test("acquisition retries and release never removes another owner's lock", async () => {
  const root = await fixtureRoot();
  const target = path.join(root, "library.json");
  const lockPath = `${target}.lock`;
  const first = await acquireFileLock(target, "rust", 100);
  await expect(acquireFileLock(target, "node", 50)).rejects.toThrow();

  const releasedAt = Date.now() + 150;
  const waiting = (async () => {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, releasedAt - Date.now())));
    await releaseFileLock(first);
  })();
  const started = Date.now();
  const second = await acquireFileLock(target, "node", 2_000);
  expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  await waiting;

  await fs.writeFile(lockPath, record("node", Date.now(), 123));
  await releaseFileLock(second);
  await expect(fs.stat(lockPath)).resolves.toBeDefined();
});

test("release of an old lock object never removes a newer generation", async () => {
  const root = await fixtureRoot();
  const target = path.join(root, "library.json");
  const lockPath = `${target}.lock`;
  const first = await acquireFileLock(target, "node", 100);
  const replacementToken = randomUUID();
  await fs.writeFile(
    lockPath,
    record("rust", Date.now(), process.pid, replacementToken),
  );

  await releaseFileLock(first);
  expect(JSON.parse(await fs.readFile(lockPath, "utf8")).token).toBe(replacementToken);
});

test("library and track-meta critical sections expose the shared Node lock", async () => {
  const root = await fixtureRoot();
  await withLibraryLock(async () => {
    const lock = JSON.parse(await fs.readFile(path.join(root, ".turkify-library.json.lock"), "utf8"));
    expect(lock.owner).toBe("node");
    expect(lock.pid).toBe(process.pid);
  }, root);
  await withTrackMetaLock(async () => {
    const lock = JSON.parse(await fs.readFile(path.join(root, ".turkify-meta.json.lock"), "utf8"));
    expect(lock.owner).toBe("node");
    expect(lock.pid).toBe(process.pid);
  }, root);
});

test("track-meta update merges into the freshest entry under its shared lock", async () => {
  const root = await fixtureRoot();
  const metaPath = path.join(root, ".turkify-meta.json");
  await fs.writeFile(metaPath, JSON.stringify({
    "song.mp3": { title: "Song", artist: "", album: "", libraryId: "rust-id", coverFile: "old.jpg", updatedAt: 1 },
  }));
  const updated = await updateTrackMetaEntry("song.mp3", (current) => {
    expect(current.libraryId).toBe("rust-id");
    return { ...current, coverFile: "new.jpg", updatedAt: 2 };
  }, root);
  expect(updated).toBe(true);
  const stored = JSON.parse(await fs.readFile(metaPath, "utf8"))["song.mp3"];
  expect(stored.libraryId).toBe("rust-id");
  expect(stored.coverFile).toBe("new.jpg");
});

test("nested library work locks a different target directory independently", async () => {
  const first = await fixtureRoot();
  const second = await fixtureRoot();
  await withLibraryLock(async () => {
    await withLibraryLock(async () => {
      const lock = JSON.parse(await fs.readFile(path.join(second, ".turkify-library.json.lock"), "utf8"));
      expect(lock.owner).toBe("node");
    }, second);
  }, first);
});

test("backup recovery waits for the interprocess library lock", async () => {
  const root = await fixtureRoot();
  const target = path.join(root, ".turkify-library.json");
  await fs.writeFile(target, "{broken");
  await fs.writeFile(`${target}.bak`, JSON.stringify({
    version: 1,
    revision: 9,
    likedIds: ["disk-1"],
    playlists: [],
    removedTrackIds: [],
    externalTracks: [],
  }));
  const held = await acquireFileLock(target, "rust", 100);
  let reading: Promise<unknown> | undefined;
  try {
    reading = readLibraryRecord(root);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await fs.readFile(target, "utf8")).toBe("{broken");
  } finally {
    await releaseFileLock(held);
  }
  await reading;
  expect(JSON.parse(await fs.readFile(target, "utf8")).revision).toBeGreaterThan(9);
});

test("Node read-modify-write passes through the same lock without losing updates", async () => {
  const root = await fixtureRoot();
  const target = path.join(root, "counter.json");
  await fs.writeFile(target, "0");
  await Promise.all(
    Array.from({ length: 10 }, () =>
      (async () => {
        for (let index = 0; index < 25; index++) {
          await withFileLock(target, "node", async () => {
            const value = Number(await fs.readFile(target, "utf8"));
            await fs.writeFile(target, String(value + 1));
          });
        }
      })(),
    ),
  );
  expect(await fs.readFile(target, "utf8")).toBe("250");
});
