import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  LIBRARY_STORE_FILE,
  readLibraryRecord,
  sanitizeLibraryState,
  writeLibraryFile,
} from "../src/lib/library-store";

/**
 * Two rules the library record has to keep.
 *
 * Quota: `removedTrackIds` is append-only (see `removeLibraryTrack`), so past
 * the cap the OLDEST removals have to go. `cleanIdList` trims from the front
 * to count, so the trimming has to be undone with a tail slice like
 * `likedIds` does. Forgetting it keeps the oldest entries and silently drops
 * every new hide.
 *
 * Read errors: a file that exists but cannot be read right now (EBUSY from an
 * indexer, EPERM, EISDIR) is not an empty library. Reporting it as "no state,
 * revision 0" turns every save into a silent drop, because the page keeps
 * naming a revision the server can no longer answer with.
 */

const OVER_CAP = 5_005;

function ids(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
}

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "turkify-library-store-"));
}

/** The holder keeps the handle open until it exits, so wait for that. */
async function stopHolder(holder: ReturnType<typeof spawn>): Promise<void> {
  if (holder.exitCode === null && holder.signalCode === null) {
    holder.kill();
    await new Promise<void>((resolve) => holder.once("exit", () => resolve()));
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
}

test("past the removal quota the newest hides survive, the oldest go", () => {
  const state = sanitizeLibraryState({
    likedIds: ids("liked", OVER_CAP),
    playlists: [],
    removedTrackIds: ids("removed", OVER_CAP),
    externalTracks: [],
  });

  expect(state).not.toBeNull();
  const removals = state!.removedTrackIds;
  const likes = state!.likedIds;

  console.log(`[I] removedTrackIds len: ${removals.length} first: ${removals[0]} last: ${removals.at(-1)}`);
  console.log(`[I] likedIds          len: ${likes.length} first: ${likes[0]} last: ${likes.at(-1)}`);
  console.log(`[I] the newest removal 'removed-${OVER_CAP - 1}' survived: ${removals.includes(`removed-${OVER_CAP - 1}`)}`);

  expect(removals).toHaveLength(5_000);
  expect(removals[0]).toBe("removed-5");
  expect(removals.at(-1)).toBe("removed-5004");
});

test("removals and likes are trimmed by the same rule", () => {
  const state = sanitizeLibraryState({
    likedIds: ids("liked", OVER_CAP),
    playlists: [],
    removedTrackIds: ids("removed", OVER_CAP),
    externalTracks: [],
  })!;

  const dropCount = (list: string[]): number => OVER_CAP - list.length;
  expect(dropCount(state.removedTrackIds)).toBe(dropCount(state.likedIds));
  expect(state.removedTrackIds.map((id) => id.replace("removed", "liked"))).toEqual(state.likedIds);
});

test("a hidden track stays hidden after the quota is passed twice", async () => {
  const dir = await tempDir();
  try {
    const first = ids("removed", 5_000);
    await writeLibraryFile(
      { likedIds: [], playlists: [], removedTrackIds: first, externalTracks: [] },
      dir,
    );
    const second = await readLibraryRecord(dir);
    await writeLibraryFile(
      { likedIds: [], playlists: [], removedTrackIds: [...second.state!.removedTrackIds, "newly-hidden"], externalTracks: [] },
      dir,
    );

    const saved = await readLibraryRecord(dir);
    expect(saved.state!.removedTrackIds).toContain("newly-hidden");
    expect(saved.state!.removedTrackIds).not.toContain("removed-0");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a missing library file is a fresh start, not a failure", async () => {
  const dir = await tempDir();
  try {
    await expect(readLibraryRecord(dir)).resolves.toEqual({ state: null, revision: 0 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test.describe("a file that exists but cannot be read", () => {
  // The store path occupied by something unreadable: readFile answers EISDIR.
  test("is thrown, never reported as an empty library", async () => {
    const dir = await tempDir();
    try {
      await fs.mkdir(path.join(dir, LIBRARY_STORE_FILE));
      const thrown = await readLibraryRecord(dir).then(
        () => null,
        (err: Error & { code?: string }) => err,
      );

      console.log(`[I] readLibraryRecord outcome: ${thrown ? `threw ${thrown.name}/${(thrown as { code?: string }).code}` : "resolved with a state"}`);

      expect(thrown).not.toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // The Windows trigger an indexer or a virus scanner produces: the file is
  // there, another process holds it exclusively, readFile answers EBUSY.
  test("locked exclusively by another process is thrown", async () => {
    test.skip(process.platform !== "win32", "exclusive-lock repro is Windows specific");
    const dir = await tempDir();
    const target = path.join(dir, LIBRARY_STORE_FILE);
    await fs.writeFile(target, '{"version":1,"revision":7,"likedIds":[],"playlists":[],"removedTrackIds":[],"externalTracks":[]}');
    const ready = path.join(dir, "lock-ready.flag");
    const holder = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `$s=[System.IO.File]::Open('${target}','Open','ReadWrite','None');` +
          `New-Item -ItemType File -Path '${ready}' -Force | Out-Null;` +
          `Start-Sleep -Seconds 20;` +
          `$s.Close()`,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    try {
      const start = Date.now();
      while (Date.now() - start < 15_000) {
        if (await fs.access(ready).then(() => true, () => false)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await fs.access(ready).then(() => true, () => false), "lock was never taken").toBe(true);

      const thrown = await readLibraryRecord(dir).then(
        () => null,
        (err: Error & { code?: string }) => err,
      );

      console.log(`[I] locked read outcome: ${thrown ? `threw ${thrown.name}/${(thrown as { code?: string }).code}` : "resolved with a state"}`);

      expect(thrown).not.toBeNull();
    } finally {
      await stopHolder(holder);
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  test("leaves the file on disk untouched and refuses the save", async () => {
    const dir = await tempDir();
    try {
      // A truncated write, then a directory in the way: the bytes a recovery
      // would need are still there and must not be replaced by the save.
      await fs.mkdir(path.join(dir, LIBRARY_STORE_FILE));
      await fs.writeFile(path.join(dir, `${LIBRARY_STORE_FILE}.bak`), "salvage-me");

      const before = await fs.readdir(dir);
      await expect(
        writeLibraryFile(
          { likedIds: ["a"], playlists: [], removedTrackIds: [], externalTracks: [] },
          dir,
        ),
      ).rejects.toThrow();
      const after = await fs.readdir(dir);

      expect(after).toEqual(before);
      expect(await fs.readFile(path.join(dir, `${LIBRARY_STORE_FILE}.bak`), "utf8")).toBe("salvage-me");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test("a corrupt file answers revision 0 so the next save can replace it", async () => {
  const dir = await tempDir();
  try {
    await fs.writeFile(path.join(dir, LIBRARY_STORE_FILE), '{"version":1,"revision":4,"likedIds":["a"');
    const record = await readLibraryRecord(dir);

    expect(record).toEqual({ state: null, revision: 0 });

    // Self-healing: the page learns revision 0, and its next save replaces the
    // unparseable bytes instead of dropping the edit.
    const cleaned = await writeLibraryFile(
      { likedIds: ["a"], playlists: [], removedTrackIds: [], externalTracks: [] },
      dir,
    );
    expect(cleaned.likedIds).toEqual(["a"]);
    expect((await readLibraryRecord(dir)).revision).toBe(1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a valid empty record at revision > 0 counts as an existing server state", async () => {
  const dir = await tempDir();
  try {
    const empty = { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] };
    await writeLibraryFile(empty, dir);
    await writeLibraryFile(empty, dir);

    const record = await readLibraryRecord(dir);
    expect(record.revision).toBe(2);
    expect(record.state).toEqual(empty);
    expect(record.status).toBe("ok");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("external-track cap eviction keeps a liked track's metadata", () => {
  const externalTracks = Array.from({ length: 2_005 }, (_, index) => ({
    id: `spotify-${index}`,
    source: "spotify" as const,
    title: `Track ${index}`,
    artist: "Artist",
    album: "Album",
    duration: 1,
    cover: "",
    externalUrl: "",
    previewUrl: null,
  }));
  const state = sanitizeLibraryState({
    likedIds: ["spotify-0"],
    playlists: [],
    removedTrackIds: [],
    externalTracks,
  });

  expect(state).not.toBeNull();
  expect(state!.externalTracks).toHaveLength(2_000);
  expect(state!.externalTracks.some((track) => track.id === "spotify-0")).toBe(true);
  expect(state!.externalTracks.some((track) => track.id === "spotify-2004")).toBe(true);
  expect(state!.externalTracks.some((track) => track.id === "spotify-1")).toBe(false);
});

test("a schema-invalid record is not empty and cannot be overwritten", async () => {
  const dir = await tempDir();
  const target = path.join(dir, LIBRARY_STORE_FILE);
  const invalid = JSON.stringify({
    version: 999,
    revision: 7,
    likedIds: ["keep-me"],
    playlists: [],
    removedTrackIds: [],
    externalTracks: [],
  });
  try {
    await fs.writeFile(target, invalid);
    await fs.writeFile(`${target}.bak`, "salvage-me");

    const record = await readLibraryRecord(dir);
    expect(record.state).toBeNull();
    expect(record.revision).toBe(7);
    expect(record.status).toBe("invalid");

    await expect(
      writeLibraryFile(
        { likedIds: ["replacement"], playlists: [], removedTrackIds: [], externalTracks: [] },
        dir,
      ),
    ).rejects.toMatchObject({ code: "LIBRARY_INVALID" });
    expect(await fs.readFile(target, "utf8")).toBe(invalid);
    expect(await fs.readFile(`${target}.bak`, "utf8")).toBe("salvage-me");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a schema-invalid main record can be recovered from a valid backup", async () => {
  const dir = await tempDir();
  const target = path.join(dir, LIBRARY_STORE_FILE);
  try {
    await fs.writeFile(
      target,
      JSON.stringify({ version: 999, revision: 7, likedIds: ["bad"] }),
    );
    await fs.writeFile(
      `${target}.bak`,
      JSON.stringify({
        version: 1,
        revision: 5,
        likedIds: ["from-backup"],
        playlists: [],
        removedTrackIds: [],
        externalTracks: [],
      }),
    );

    const record = await readLibraryRecord(dir);
    expect(record.status).toBe("ok");
    expect(record.state?.likedIds).toEqual(["from-backup"]);
    expect(JSON.parse(await fs.readFile(target, "utf8")).likedIds).toEqual(["from-backup"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("backup recovery advances past the revision the broken file had", async () => {
  const dir = await tempDir();
  const target = path.join(dir, LIBRARY_STORE_FILE);
  try {
    await writeLibraryFile(
      { likedIds: ["a"], playlists: [], removedTrackIds: [], externalTracks: [] },
      dir,
    );
    await writeLibraryFile(
      { likedIds: ["a", "b"], playlists: [], removedTrackIds: [], externalTracks: [] },
      dir,
    );
    await fs.writeFile(target, '{"version":1,"revision":2,"likedIds":["broken"');

    const record = await readLibraryRecord(dir);
    expect(record.state?.likedIds).toEqual(["a"]);
    expect(record.revision).toBeGreaterThan(2);
    expect(JSON.parse(await fs.readFile(target, "utf8")).revision).toBe(record.revision);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
