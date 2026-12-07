import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { isMetaEntry, isSafeCoverFileName } from "../src/lib/track-meta";

test("cover names must be plain image file names", () => {
  expect(isSafeCoverFileName("cover.jpg")).toBe(true);
  expect(isSafeCoverFileName("Song Name.WEBP")).toBe(true);
  for (const bad of ["other.mp3", "track.flac", "notes.txt", ".hidden.jpg", "../x.jpg", "a/b.jpg", "a\\b.png", "", "x\u0000.jpg", "noext"]) {
    expect(isSafeCoverFileName(bad), bad).toBe(false);
  }
  const base = { title: "T", artist: "", album: "", updatedAt: 1 };
  expect(isMetaEntry({ ...base, coverFile: "a.jpg" })).toBe(true);
  expect(isMetaEntry({ ...base, coverFile: "victim.mp3" })).toBe(false);
});

test("media delete never unlinks a non-image file named as coverFile", async () => {
  const prevDataDir = process.env.TURKIFY_DATA_DIR;
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-delete-cover-guard-"));
  process.env.TURKIFY_DATA_DIR = tempRoot;
  const req = createRequire(path.join(process.cwd(), "package.json"));
  const clearModules = () => {
    for (const key of Object.keys(req.cache)) {
      if (
        key.includes(`${path.sep}src${path.sep}lib${path.sep}data-dir`) ||
        key.includes(`${path.sep}src${path.sep}lib${path.sep}musics-dir`) ||
        key.includes(`${path.sep}src${path.sep}lib${path.sep}track-meta`) ||
        key.includes(`${path.sep}src${path.sep}lib${path.sep}file-lock`) ||
        key.includes(`${path.sep}src${path.sep}app${path.sep}api${path.sep}media${path.sep}`)
      ) {
        delete req.cache[key];
      }
    }
  };

  try {
    clearModules();
    const { POST: DEL } = req("./src/app/api/media/delete/route") as typeof import("../src/app/api/media/delete/route");
    const { readTrackMeta } = req("./src/lib/track-meta") as typeof import("../src/lib/track-meta");
    const musics = path.join(tempRoot, "Musics");
    await fs.promises.mkdir(musics, { recursive: true });
    const old = new Date(Date.now() - 10 * 60 * 1000);
    const remove = (fileName: string) => DEL(
      new NextRequest("http://localhost/api/media/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName }),
      }),
    );

    // Hand-edited metadata points the cover at another track's audio and at
    // an arbitrary text file; both must survive the delete.
    await fs.promises.writeFile(path.join(musics, "a.mp3"), "a");
    await fs.promises.writeFile(path.join(musics, "victim.mp3"), "victim");
    await fs.promises.writeFile(path.join(musics, "b.mp3"), "b");
    await fs.promises.writeFile(path.join(musics, "notes.txt"), "notes");
    for (const name of ["victim.mp3", "notes.txt"]) {
      await fs.promises.utimes(path.join(musics, name), old, old);
    }
    await fs.promises.writeFile(
      path.join(musics, ".turkify-meta.json"),
      JSON.stringify({
        "a.mp3": { title: "A", artist: "", album: "", coverFile: "victim.mp3", updatedAt: 1 },
        "b.mp3": { title: "B", artist: "", album: "", coverFile: "notes.txt", updatedAt: 1 },
      }),
    );

    // The unsafe cover reference is dropped on read but the title stays.
    const meta = await readTrackMeta();
    expect(meta["a.mp3"]?.title).toBe("A");
    expect(meta["a.mp3"]?.coverFile).toBeUndefined();

    expect((await remove("a.mp3")).status).toBe(200);
    expect((await remove("b.mp3")).status).toBe(200);
    expect(fs.existsSync(path.join(musics, "a.mp3"))).toBe(false);
    expect(fs.existsSync(path.join(musics, "victim.mp3"))).toBe(true);
    expect(fs.existsSync(path.join(musics, "notes.txt"))).toBe(true);
  } finally {
    clearModules();
    if (prevDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = prevDataDir;
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
});
