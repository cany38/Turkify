import { expect, test } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { NextRequest } from "next/server";

function freshMediaRoute() {
  const req = createRequire(path.join(process.cwd(), "package.json"));
  for (const key of Object.keys(req.cache)) {
    if (
      key.includes(`${path.sep}src${path.sep}app${path.sep}api${path.sep}media${path.sep}`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}musics-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}data-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}track-meta`)
    ) {
      delete req.cache[key];
    }
  }
  return req("./src/app/api/media/save/route") as typeof import("../src/app/api/media/save/route");
}

test("W1-04-A09: failed final claim never deletes an existing Musics file", async () => {
  test.skip(
    !fs.existsSync(path.join(process.cwd(), "src", "lib", "file-lock.ts")),
    "file-lock.ts is provided by the companion lock fix",
  );
  const previousData = process.env.TURKIFY_DATA_DIR;
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-media-claim-"));
  process.env.TURKIFY_DATA_DIR = root;
  const originalAccess = fs.promises.access;
  const originalCreate = fs.createWriteStream;
  try {
    const { MUSICS_DIR } = (() => {
      const req = createRequire(path.join(process.cwd(), "package.json"));
      return req("./src/lib/musics-dir") as typeof import("../src/lib/musics-dir");
    })();
    await fs.promises.mkdir(MUSICS_DIR, { recursive: true });
    const desired = path.join(MUSICS_DIR, "clip.mp4");
    await fs.promises.writeFile(desired, "existing");

    const { POST } = freshMediaRoute();
    const staging = path.join(MUSICS_DIR, ".upload-chunks");
    await fs.promises.mkdir(staging, { recursive: true });

    // Let the staged part write through, but make the final name claim fail
    // as if the destination were simultaneously taken/blocked.
    (fs.promises as { access: typeof fs.promises.access }).access = (async () => {
      const error = new Error("missing") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }) as typeof fs.promises.access;
    (fs as { createWriteStream: typeof fs.createWriteStream }).createWriteStream = ((target: fs.PathLike) => {
      if (path.resolve(String(target)) === path.resolve(desired)) {
        const error = new Error("denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return originalCreate(target, { flags: "w" });
    }) as typeof fs.createWriteStream;

    const response = await POST(
      new NextRequest(
        "http://localhost/api/media/save?name=clip.mp4&uploadId=claim1&chunkIndex=0&totalChunks=1&video=1",
        { method: "POST", body: new Uint8Array([1, 2, 3, 4]) },
      ),
    );
    expect(response.status).toBe(500);
    expect(await fs.promises.readFile(desired, "utf8")).toBe("existing");
  } finally {
    (fs.promises as { access: typeof fs.promises.access }).access = originalAccess;
    (fs as { createWriteStream: typeof fs.createWriteStream }).createWriteStream = originalCreate;
    if (previousData === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previousData;
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});