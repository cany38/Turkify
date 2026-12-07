import { expect, test } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { NextRequest } from "next/server";

import { inferDownloadedFormatInfo } from "../src/lib/format-info-cache";
import {
  ALLOWED_MEDIA_EXTENSIONS,
  MEDIA_CONTENT_TYPES,
  MEDIA_EXT_PATTERN,
  VIDEO_MEDIA_EXTENSIONS,
} from "../src/lib/media-formats";
import { isVideoFileName } from "../src/lib/podcast";

test("wide audio and video extensions are accepted and mapped cleanly", () => {
  for (const name of [
    "song.wav",
    "song.mp3",
    "song.aac",
    "song.m4a",
    "song.opus",
    "song.ogg",
    "song.flac",
    "song.wma",
    "song.aiff",
    "clip.mp4",
    "clip.mkv",
    "clip.mov",
    "clip.3gp",
    "clip.avi",
    "clip.webm",
  ]) {
    expect(MEDIA_EXT_PATTERN.test(name)).toBe(true);
    const ext = name.split(".").pop()!;
    expect(ALLOWED_MEDIA_EXTENSIONS.has(`.${ext}`)).toBe(true);
    expect(MEDIA_CONTENT_TYPES[`.${ext}`]).toBeTruthy();
  }

  expect(isVideoFileName("clip.mp4")).toBe(true);
  expect(isVideoFileName("clip.mkv")).toBe(true);
  expect(isVideoFileName("clip.3gp")).toBe(true);
  expect(isVideoFileName("song.wav")).toBe(false);
  expect(VIDEO_MEDIA_EXTENSIONS.has("webm")).toBe(false);
});

test("inferDownloadedFormatInfo preserves wav, wide audio codecs, and video formats", () => {
  expect(inferDownloadedFormatInfo("track.wav", 44100 * 4 * 10, 10)).toMatchObject({
    ext: "wav",
    codec: "wav",
  });
  expect(inferDownloadedFormatInfo("track.mp3", 1920000, 120)).toMatchObject({
    ext: "mp3",
    codec: "mp3",
    bitrate: 128,
  });
  expect(inferDownloadedFormatInfo("track.aac", 1600000, 100)).toMatchObject({
    ext: "aac",
    codec: "aac",
  });
  expect(inferDownloadedFormatInfo("track.wma", 1600000, 100)).toMatchObject({
    ext: "wma",
    codec: "wma",
  });
  expect(inferDownloadedFormatInfo("clip.mp4", 5_000_000, 60, true)).toMatchObject({
    ext: "mp4",
    codec: "aac",
    bitrate: null,
  });
  expect(inferDownloadedFormatInfo("clip.mkv", 5_000_000, 60, true)).toMatchObject({
    ext: "mkv",
    codec: "aac",
    bitrate: null,
  });
});

test("media save route persists wide uploads, chunked videos, and lists them from Musics", async () => {
  const prevDataDir = process.env.TURKIFY_DATA_DIR;
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-media-test-"));
  process.env.TURKIFY_DATA_DIR = tempRoot;
  const req = createRequire(path.join(process.cwd(), "package.json"));
  const clearModules = () => {
    for (const key of Object.keys(req.cache)) {
      if (
        key.includes(`${path.sep}src${path.sep}lib${path.sep}data-dir`) ||
        key.includes(`${path.sep}src${path.sep}lib${path.sep}musics-dir`) ||
        key.includes(`${path.sep}src${path.sep}lib${path.sep}track-meta`) ||
        key.includes(`${path.sep}src${path.sep}app${path.sep}api${path.sep}media${path.sep}`)
      ) {
        delete req.cache[key];
      }
    }
  };
  try {
    clearModules();
    // `require` (not `import`) so the cache sweep above really re-resolves
    // MUSICS_DIR: Playwright keeps `import()`ed modules in its own registry,
    // which the sweep cannot reach, so a route loaded by an earlier test file
    // would keep its stale data dir.
    const { MUSICS_DIR } = req("./src/lib/musics-dir") as typeof import("../src/lib/musics-dir");
    expect(MUSICS_DIR).toBe(path.join(tempRoot, "Musics"));
    const { POST } = req("./src/app/api/media/save/route") as typeof import("../src/app/api/media/save/route");
    const { GET } = req("./src/app/api/media/list/route") as typeof import("../src/app/api/media/list/route");

    const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
    const wavReq = new NextRequest("http://localhost/api/media/save?name=demo.wav", {
      method: "POST",
      body: wavBytes,
    });
    const wavRes = await POST(wavReq);
    expect(wavRes.status).toBe(200);
    expect(await wavRes.json()).toMatchObject({
      saved: true,
      skipped: false,
      name: "demo.wav",
    });

    // Chunked video upload (also tests .webm with ?video=1 persisting video flag)
    const part1 = new Uint8Array([10, 20, 30, 40]);
    const part2 = new Uint8Array([50, 60]);
    const c1 = await POST(
      new NextRequest(
        "http://localhost/api/media/save?name=clip.webm&uploadId=test1&chunkIndex=0&totalChunks=2&video=1",
        { method: "POST", body: part1 },
      ),
    );
    expect(c1.status).toBe(200);
    expect(await c1.json()).toMatchObject({ partial: true, chunkIndex: 0 });

    const c2 = await POST(
      new NextRequest(
        "http://localhost/api/media/save?name=clip.webm&uploadId=test1&chunkIndex=1&totalChunks=2&video=1",
        { method: "POST", body: part2 },
      ),
    );
    expect(c2.status).toBe(200);
    expect(await c2.json()).toMatchObject({
      saved: true,
      skipped: false,
      name: "clip.webm",
    });

    const listRes = await GET();
    expect(listRes.status).toBe(200);
    const items = (await listRes.json()) as Array<{ fileName: string; video?: boolean; size: number }>;
    const wavItem = items.find((i) => i.fileName === "demo.wav");
    const webmItem = items.find((i) => i.fileName === "clip.webm");
    expect(wavItem).toBeTruthy();
    expect(wavItem?.size).toBe(wavBytes.length);
    expect(wavItem?.video).toBeUndefined();
    expect(webmItem).toBeTruthy();
    expect(webmItem?.size).toBe(6);
    expect(webmItem?.video).toBe(true);

    // Deleting wide audio and video formats (.mp4 / .mkv / .wav / .webm) from Musics succeeds.
    const { POST: DEL } = req("./src/app/api/media/delete/route") as typeof import("../src/app/api/media/delete/route");
    for (const ext of ["mp4", "mkv", "mov"]) {
      const upload = await POST(
        new NextRequest(`http://localhost/api/media/save?name=clip.${ext}&video=1`, {
          method: "POST",
          body: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
        }),
      );
      expect(upload.status).toBe(200);
      const deleted = await DEL(
        new NextRequest("http://localhost/api/media/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName: `clip.${ext}` }),
        }),
      );
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({ deleted: true });
    }

    const delWebm = await DEL(
      new NextRequest("http://localhost/api/media/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "clip.webm" }),
      }),
    );
    expect(delWebm.status).toBe(200);

    // Two writers of the same name race: one wins, the other sees the same
    // bytes and skips. The losing writer must not leave a second copy behind.
    const raceBody = () => new Uint8Array([9, 8, 7, 6]);
    const [raceA, raceB] = await Promise.all([
      POST(new NextRequest("http://localhost/api/media/save?name=race.mp4&video=1", {
        method: "POST",
        body: raceBody(),
      })),
      POST(new NextRequest("http://localhost/api/media/save?name=race.mp4&video=1", {
        method: "POST",
        body: raceBody(),
      })),
    ]);
    expect(raceA.status).toBe(200);
    expect(raceB.status).toBe(200);
    const raceResults = [await raceA.json(), await raceB.json()];
    expect(raceResults.filter((item) => item.saved === true)).toHaveLength(1);
    expect(raceResults.filter((item) => item.skipped === true)).toHaveLength(1);
    const afterRace = (await (await GET()).json()) as Array<{ fileName: string }>;
    expect(afterRace.filter((item) => item.fileName.startsWith("race"))).toHaveLength(1);
  } finally {
    clearModules();
    if (prevDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = prevDataDir;
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
});
