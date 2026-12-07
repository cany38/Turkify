import { expect, test } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { NextRequest } from "next/server";

function freshRoute(modulePath: string) {
  const req = createRequire(path.join(process.cwd(), "package.json"));
  for (const key of Object.keys(req.cache)) {
    if (
      key.includes(`${path.sep}src${path.sep}app${path.sep}api${path.sep}remix${path.sep}save${path.sep}`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}download-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}data-dir`)
    ) {
      delete req.cache[key];
    }
  }
  return req(modulePath) as typeof import("../src/app/api/remix/save/route");
}

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-remix-route-"));
  const previousData = process.env.TURKIFY_DATA_DIR;
  const previousLan = process.env.TURKIFY_LAN_TOKEN;
  const previousHost = process.env.TURKIFY_HOST_TOKEN;
  process.env.TURKIFY_DATA_DIR = dir;
  try {
    await fs.promises.writeFile(
      path.join(dir, ".turkify-download-dir.json"),
      JSON.stringify({ dir }),
      "utf8",
    );
    await run(dir);
  } finally {
    if (previousData === undefined) delete process.env.TURKIFY_DATA_DIR;
    else process.env.TURKIFY_DATA_DIR = previousData;
    if (previousLan === undefined) delete process.env.TURKIFY_LAN_TOKEN;
    else process.env.TURKIFY_LAN_TOKEN = previousLan;
    if (previousHost === undefined) delete process.env.TURKIFY_HOST_TOKEN;
    else process.env.TURKIFY_HOST_TOKEN = previousHost;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

test("Y-29: a failed open never removes a pre-existing desired WAV", async () => {
  await withTempDir(async (dir) => {
    const desired = path.join(dir, "Song.wav");
    await fs.promises.writeFile(desired, "original");
    const { POST } = freshRoute("./src/app/api/remix/save/route");
    const originalCreate = fs.createWriteStream;
    (fs as { createWriteStream: typeof fs.createWriteStream }).createWriteStream = (() => {
      const error = new Error("denied") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    }) as typeof fs.createWriteStream;
    try {
      const response = await POST(
        new NextRequest("http://localhost/api/remix/save?name=Song.wav", {
          method: "POST",
          body: new Uint8Array([1, 2, 3, 4]),
        }),
      );
      expect(response.status).toBe(500);
    } finally {
      (fs as { createWriteStream: typeof fs.createWriteStream }).createWriteStream = originalCreate;
    }
    expect(await fs.promises.readFile(desired, "utf8")).toBe("original");
  });
});

test("Y-16: LAN clients cannot write remix files on the host", async () => {
  await withTempDir(async () => {
    process.env.TURKIFY_LAN_TOKEN = "lan";
    process.env.TURKIFY_HOST_TOKEN = "host";
    const { POST } = freshRoute("./src/app/api/remix/save/route");
    const response = await POST(
      new NextRequest("http://localhost/api/remix/save?name=Song.wav", {
        method: "POST",
        body: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "HOST_ONLY" });
  });
});