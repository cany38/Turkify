import { expect, test } from "@playwright/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  SHARED_SETTINGS_FILE,
  readSharedSettings,
  startTransfer,
  transferJobs,
} from "../src/lib/transfer";
import { readTrackMeta } from "../src/lib/track-meta";

async function runTransfer(
  dir: string,
  serve: typeof fetch,
): Promise<ReturnType<typeof startTransfer>> {
  transferJobs.clear();
  const id = `integrity-${Date.now()}-${Math.random()}`;
  const job = startTransfer(id, "http://phone:3401", "tok", { musicsDir: dir, fetchImpl: serve });
  await expect.poll(() => job.state, { timeout: 15_000 }).not.toBe("running");
  transferJobs.clear();
  return job;
}

function emptyList(): Response {
  return new Response(JSON.stringify([]), { status: 200 });
}

function emptyLibrary(): Response {
  return new Response(
    JSON.stringify({ state: { likedIds: [], playlists: [], removedTrackIds: [], externalTracks: [] } }),
    { status: 200 },
  );
}

test("a source with no staged settings clears the previous source's file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-settings-clear-"));
  try {
    await fs.writeFile(
      path.join(dir, SHARED_SETTINGS_FILE),
      JSON.stringify({ history: { "download-old": { count: 9, lastPlayed: 1 } } }),
      "utf8",
    );
    const serve: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/media/list")) return emptyList();
      if (url.includes("/api/library")) return emptyLibrary();
      if (url.includes("/api/device-keys")) {
        return new Response(JSON.stringify({ bundle: null }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const job = await runTransfer(dir, serve);
    expect(job.settingsState).toBe("not_staged");
    await expect(fs.access(path.join(dir, SHARED_SETTINGS_FILE))).rejects.toThrow();
    await expect(readSharedSettings(dir)).resolves.toBeNull();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("publish does not overwrite a file created after the transfer snapshot", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-publish-race-"));
  const track = {
    fileName: "song.mp3",
    title: "Remote",
    artist: "Source",
    album: "",
    libraryId: "lib-remote",
  };
  const userRecord = { title: "User", artist: "Owner", album: "", updatedAt: 1 };
  try {
    const serve: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/media/list")) {
        return new Response(JSON.stringify([track]), { status: 200 });
      }
      if (url.includes("/api/library")) return emptyLibrary();
      if (url.includes("/api/device-keys")) {
        return new Response(JSON.stringify({ bundle: null }), { status: 200 });
      }
      if (url.includes("/api/media?f=") && url.includes(encodeURIComponent(track.fileName))) {
        // The local snapshot is already taken; this file appears afterwards.
        await fs.writeFile(path.join(dir, track.fileName), "user-audio", "utf8");
        await fs.writeFile(
          path.join(dir, ".turkify-meta.json"),
          JSON.stringify({ [track.fileName]: userRecord }),
          "utf8",
        );
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const job = await runTransfer(dir, serve);
    expect(job.copied).toBe(0);
    expect(job.failed).toBe(1);
    await expect(fs.readFile(path.join(dir, track.fileName), "utf8")).resolves.toBe("user-audio");
    const meta = await readTrackMeta(dir);
    expect(meta[track.fileName]?.title).toBe("User");
    expect(meta[track.fileName]?.artist).toBe("Owner");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a metadata write failure does not publish or count the track", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-meta-fail-"));
  const track = {
    fileName: "song.mp3",
    title: "Remote",
    artist: "Source",
    album: "",
    libraryId: "lib-remote",
  };
  try {
    // readTrackMetaRaw cannot read a directory, so saveTrackMetaEntry fails.
    await fs.mkdir(path.join(dir, ".turkify-meta.json"));
    const serve: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/media/list")) {
        return new Response(JSON.stringify([track]), { status: 200 });
      }
      if (url.includes("/api/library")) return emptyLibrary();
      if (url.includes("/api/device-keys")) {
        return new Response(JSON.stringify({ bundle: null }), { status: 200 });
      }
      if (url.includes("/api/media?f=") && url.includes(encodeURIComponent(track.fileName))) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const job = await runTransfer(dir, serve);
    expect(job.copied).toBe(0);
    expect(job.failed).toBe(1);
    await expect(fs.access(path.join(dir, track.fileName))).rejects.toThrow();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});