import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

test("media delete keeps shared and freshly written covers, removes old unreferenced ones", async () => {
  const prevDataDir = process.env.TURKIFY_DATA_DIR;
  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-delete-toctou-"));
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
    const { saveTrackMetaEntry, readTrackMeta } = req("./src/lib/track-meta") as typeof import("../src/lib/track-meta");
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

    // A cover shared with another track survives the first delete.
    await fs.promises.writeFile(path.join(musics, "a.mp3"), "a");
    await fs.promises.writeFile(path.join(musics, "b.mp3"), "b");
    await fs.promises.writeFile(path.join(musics, "shared.jpg"), "cover");
    await fs.promises.utimes(path.join(musics, "shared.jpg"), old, old);
    await saveTrackMetaEntry("a.mp3", { title: "A", artist: "", album: "", coverFile: "shared.jpg", updatedAt: 1 });
    await saveTrackMetaEntry("b.mp3", { title: "B", artist: "", album: "", coverFile: "shared.jpg", updatedAt: 1 });
    expect((await remove("a.mp3")).status).toBe(200);
    expect(fs.existsSync(path.join(musics, "shared.jpg"))).toBe(true);
    expect((await readTrackMeta())["a.mp3"]).toBeUndefined();

    // A freshly written cover may belong to an upload still in flight.
    await fs.promises.writeFile(path.join(musics, "c.mp3"), "c");
    await fs.promises.writeFile(path.join(musics, "fresh.jpg"), "fresh");
    await saveTrackMetaEntry("c.mp3", { title: "C", artist: "", album: "", coverFile: "fresh.jpg", updatedAt: 1 });
    expect((await remove("c.mp3")).status).toBe(200);
    expect(fs.existsSync(path.join(musics, "fresh.jpg"))).toBe(true);

    // An old cover no current record references goes with the track.
    await fs.promises.writeFile(path.join(musics, "d.mp3"), "d");
    await fs.promises.writeFile(path.join(musics, "old.jpg"), "old");
    await fs.promises.utimes(path.join(musics, "old.jpg"), old, old);
    await saveTrackMetaEntry("d.mp3", { title: "D", artist: "", album: "", coverFile: "old.jpg", updatedAt: 1 });
    expect((await remove("d.mp3")).status).toBe(200);
    expect(fs.existsSync(path.join(musics, "old.jpg"))).toBe(false);
  } finally {
    clearModules();
    if (prevDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = prevDataDir;
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
});