import { expect, test } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { EventEmitter } from "events";
import { NextRequest } from "next/server";

const req = createRequire(path.join(process.cwd(), "package.json"));

type RemixGlobals = typeof globalThis & {
  __turkifyRemixUploads?: Map<string, unknown>;
  __turkifyRemixUploadLock?: Promise<void>;
};

function resetRemixState() {
  const globals = globalThis as RemixGlobals;
  globals.__turkifyRemixUploads = undefined;
  globals.__turkifyRemixUploadLock = undefined;
  for (const key of Object.keys(req.cache)) {
    if (
      key.includes(`${path.sep}src${path.sep}app${path.sep}api${path.sep}remix${path.sep}save${path.sep}`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}download-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}data-dir`) ||
      key.includes(`${path.sep}src${path.sep}lib${path.sep}external-audio`)
    ) {
      delete req.cache[key];
    }
  }
  return req("./src/app/api/remix/save/route") as typeof import("../src/app/api/remix/save/route");
}

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "turkify-remix-multipart-"));
  const previousData = process.env.TURKIFY_DATA_DIR;
  const previousTools = process.env.TURKIFY_TOOLS_DIR;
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
    if (previousTools === undefined) delete process.env.TURKIFY_TOOLS_DIR;
    else process.env.TURKIFY_TOOLS_DIR = previousTools;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function chunkRequest(
  uploadId: string,
  index: number,
  count: number,
  total: number,
  body: Uint8Array,
  name = "Song.wav",
) {
  return new NextRequest(
    `http://localhost/api/remix/save?name=${encodeURIComponent(name)}&uploadId=${uploadId}&index=${index}&count=${count}&total=${total}`,
    { method: "POST", body: Uint8Array.from(body).buffer as ArrayBuffer },
  );
}

function partials(dir: string) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(".turkify-remix-") && name.endsWith(".part"));
}

test("remix multipart rejects duplicate/out-of-order chunks and publishes one WAV", async () => {
  await withTempDir(async (dir) => {
    const { POST } = resetRemixState();
    const id = "upload-order-001";
    const chunk = new Uint8Array(1024).fill(7);

    const first = await POST(chunkRequest(id, 0, 3, 3072, chunk));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({ saved: false, index: 0 });
    expect(firstBody.name).toMatch(/^\.turkify-remix-.*\.part$/);
    expect(partials(dir)).toEqual([firstBody.name]);

    expect((await POST(chunkRequest(id, 1, 3, 3072, chunk))).status).toBe(200);
    expect((await POST(chunkRequest(id, 1, 3, 3072, chunk))).status).toBe(409);

    const last = await POST(chunkRequest(id, 2, 3, 3072, chunk));
    expect(last.status).toBe(200);
    expect(await last.json()).toMatchObject({ saved: true, name: "Song.wav", bytes: 3072 });
    expect(await fs.promises.readFile(path.join(dir, "Song.wav"))).toEqual(
      Buffer.concat([Buffer.from(chunk), Buffer.from(chunk), Buffer.from(chunk)]),
    );
    expect(partials(dir)).toEqual([]);
  });
});

test("remix multipart restart replaces the old partial and enforces the active cap", async () => {
  await withTempDir(async (dir) => {
    const { POST } = resetRemixState();
    const id = "upload-restart-01";
    const first = await (await POST(chunkRequest(id, 0, 2, 2048, new Uint8Array([1])))).json();
    const restarted = await POST(chunkRequest(id, 0, 2, 2048, new Uint8Array([2])));
    expect(restarted.status).toBe(200);
    const second = await restarted.json();
    expect(second.name).not.toBe(first.name);
    expect(fs.existsSync(path.join(dir, first.name))).toBe(false);
    expect(fs.existsSync(path.join(dir, second.name))).toBe(true);

    for (let i = 0; i < 15; i++) {
      const response = await POST(
        chunkRequest(`upload-cap-${String(i).padStart(3, "0")}`, 0, 2, 1024, new Uint8Array([1])),
      );
      expect(response.status).toBe(200);
    }
    const capped = await POST(chunkRequest("upload-cap-overflow", 0, 2, 1024, new Uint8Array([1])));
    expect(capped.status).toBe(429);
    expect(await capped.json()).toMatchObject({ error: expect.stringContaining("çok fazla") });
  });
});

test("remix multipart staging reservation rejects overcommit before writing", async () => {
  await withTempDir(async () => {
    const { POST } = resetRemixState();
    const large = 600 * 1024 * 1024;
    for (const id of ["upload-reserve-001", "upload-reserve-002"]) {
      const response = await POST(chunkRequest(id, 0, 2, large, new Uint8Array([1])));
      expect(response.status).toBe(200);
    }

    const over = await POST(chunkRequest("upload-reserve-003", 0, 2, large, new Uint8Array([1])));
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ error: expect.stringContaining("alanı doldu") });
  });
});

test("concurrent duplicate final chunks produce one file and one conflict", async () => {
  await withTempDir(async (dir) => {
    const { POST } = resetRemixState();
    const id = "upload-concurrent-1";
    const chunk = new Uint8Array(1024).fill(5);
    expect((await POST(chunkRequest(id, 0, 2, 2048, chunk))).status).toBe(200);

    const [a, b] = await Promise.all([
      POST(chunkRequest(id, 1, 2, 2048, chunk)),
      POST(chunkRequest(id, 1, 2, 2048, chunk)),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await fs.promises.readFile(path.join(dir, "Song.wav"))).toEqual(
      Buffer.concat([Buffer.from(chunk), Buffer.from(chunk)]),
    );
    expect(partials(dir)).toEqual([]);
  });
});

test("remix multipart restart discovers orphaned staging bytes for the quota", async () => {
  await withTempDir(async (dir) => {
    const orphan = path.join(dir, ".turkify-remix-orphan.part");
    await fs.promises.writeFile(orphan, "x");
    const originalStat = fs.promises.stat;
    (fs.promises as { stat: typeof fs.promises.stat }).stat = (async (target: fs.PathLike) => {
      if (path.resolve(String(target)) === path.resolve(orphan)) {
        return {
          isFile: () => true,
          size: 2 * 600 * 1024 * 1024 + 1,
          mtimeMs: Date.now(),
        } as fs.Stats;
      }
      return originalStat(target);
    }) as typeof fs.promises.stat;
    try {
      const { POST } = resetRemixState();
      const response = await POST(
        chunkRequest("upload-quota-0001", 0, 2, 1024, new Uint8Array([1])),
      );
      expect(response.status).toBe(413);
      expect(partials(dir)).toEqual([".turkify-remix-orphan.part"]);
    } finally {
      (fs.promises as { stat: typeof fs.promises.stat }).stat = originalStat;
    }
  });
});

test("remix FFmpeg conversion reserves the final name before starting", async () => {
  await withTempDir(async (dir) => {
    const tools = path.join(dir, "tools");
    await fs.promises.mkdir(tools);
    await fs.promises.writeFile(path.join(tools, "ffmpeg"), "");
    process.env.TURKIFY_TOOLS_DIR = tools;

    const childProcess = req("node:child_process") as typeof import("node:child_process");
    const originalSpawn = childProcess.spawn;
    let reservedAtStart = false;
    class FakeChild extends EventEmitter {
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      pid = undefined;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      kill() {
        return true;
      }
    }
    (childProcess as { spawn: typeof childProcess.spawn }).spawn = ((_command: string, args: string[]) => {
      const child = new FakeChild();
      reservedAtStart = fs.existsSync(path.join(dir, "Song.mp3"));
      const output = args[args.length - 1];
      process.nextTick(() => {
        void fs.promises.writeFile(output, Buffer.alloc(2048, 3)).then(() => {
          child.exitCode = 0;
          child.emit("close", 0);
        });
      });
      return child;
    }) as unknown as typeof childProcess.spawn;

    try {
      const { POST } = resetRemixState();
      const response = await POST(
        new NextRequest("http://localhost/api/remix/save?name=Song.mp3&format=mp3", {
          method: "POST",
          body: new Uint8Array(2048).fill(1).buffer as ArrayBuffer,
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ saved: true, name: "Song.mp3", bytes: 2048 });
      expect(reservedAtStart).toBe(true);
      expect(fs.existsSync(path.join(dir, "Song.wav"))).toBe(false);
      expect(partials(dir)).toEqual([]);
    } finally {
      (childProcess as { spawn: typeof childProcess.spawn }).spawn = originalSpawn;
    }
  });
});