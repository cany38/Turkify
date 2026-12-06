import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, test } from "@playwright/test";

/**
 * What a paired device gets from the 3401 gateway's /api/device-keys.
 *
 * The page stages this computer's key, audio settings and listening history
 * in server memory. The gateway used to read only the file a transfer had
 * pulled from somewhere else, so opening sharing never handed this
 * computer's own settings to anyone.
 *
 * Runs the real request handler on a loopback socket against a throwaway data
 * folder, so the user's own sharing state is never touched.
 */
const previousDataDir = process.env.TURKIFY_DATA_DIR;
let dataDir = "";

test.beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "turkify-gateway-"));
  process.env.TURKIFY_DATA_DIR = dataDir;
});

test.afterAll(async () => {
  if (previousDataDir === undefined) delete process.env.TURKIFY_DATA_DIR;
  else process.env.TURKIFY_DATA_DIR = previousDataDir;
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function withGateway(run: (base: string, token: string) => Promise<void>): Promise<void> {
  const { handleRequest } = await import("../src/lib/share-gateway");
  const { ensureLanShareToken, writeLanShareState } = await import("../src/lib/share-server");
  await writeLanShareState(true);
  const token = await ensureLanShareToken();
  const server = http.createServer((request, response) => void handleRequest(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${port}`, token);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("a paired device receives what this computer's page staged", async () => {
  const { stageSettings } = await import("../src/lib/staged-settings");
  stageSettings({
    youtube: { apiKey: "test-key-not-real" },
    audioFormat: "opus",
    history: { "download-abc": { count: 4, lastPlayed: 1 } },
  });
  await withGateway(async (base, token) => {
    const response = await fetch(`${base}/api/device-keys`, {
      headers: { Cookie: `turkify_lan=${token}` },
    });
    expect(response.status).toBe(200);
    const { bundle } = (await response.json()) as { bundle: unknown };
    expect(bundle).toEqual({
      youtube: { apiKey: "test-key-not-real" },
      audioFormat: "opus",
      history: { "download-abc": { count: 4, lastPlayed: 1 } },
    });
  });
});

test("without the pairing token the settings stay home", async () => {
  await withGateway(async (base) => {
    const response = await fetch(`${base}/api/device-keys`);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("test-key-not-real");
  });
});

test("concurrent token creation returns one value and matches the file", async () => {
  const { ensureLanShareToken, readLanShareToken } = await import("../src/lib/share-server");
  await fs.rm(path.join(dataDir, ".runtime"), { recursive: true, force: true });

  const values = await Promise.all(
    Array.from({ length: 8 }, () => ensureLanShareToken()),
  );

  expect(new Set(values).size).toBe(1);
  expect(await readLanShareToken()).toBe(values[0]);
});

test("a partial token file is repaired and the returned token matches the file", async () => {
  const { ensureLanShareToken, readLanShareToken } = await import("../src/lib/share-server");
  const runtime = path.join(dataDir, ".runtime");
  await fs.mkdir(runtime, { recursive: true });
  await fs.writeFile(path.join(runtime, "lan-token"), "short", "utf8");

  const token = await ensureLanShareToken();

  expect(token).toMatch(/^[A-Za-z0-9_-]{16,256}$/);
  expect(await readLanShareToken()).toBe(token);
  expect((await fs.readdir(runtime)).filter((name) => name.includes(".tmp-"))).toEqual([]);
});

test("starting an already running gateway repairs the on-disk sharing flag", async () => {
  const { shareGatewayRunning, startShareGateway, stopShareGateway } = await import(
    "../src/lib/share-gateway"
  );
  const { readLanShareState, writeLanShareState } = await import("../src/lib/share-server");
  const port = 46000 + (process.pid % 500);

  try {
    await startShareGateway(port);
    expect(shareGatewayRunning()).toBe(true);
    await writeLanShareState(false);

    await startShareGateway(port);

    expect(shareGatewayRunning()).toBe(true);
    expect((await readLanShareState()).enabled).toBe(true);
  } finally {
    await stopShareGateway();
  }
  expect((await readLanShareState()).enabled).toBe(false);
});

test("overlapping stop and start leave the socket and disk state consistent", async () => {
  const { shareGatewayRunning, startShareGateway, stopShareGateway } = await import(
    "../src/lib/share-gateway"
  );
  const { readLanShareState } = await import("../src/lib/share-server");
  const port = 46500 + (process.pid % 500);

  await startShareGateway(port);
  try {
    for (let round = 0; round < 5; round += 1) {
      await Promise.all([stopShareGateway(), startShareGateway(port)]);
      expect(shareGatewayRunning()).toBe(true);
      expect((await readLanShareState()).enabled).toBe(true);
    }
  } finally {
    await stopShareGateway();
  }
});
  test("the track list carries each song's record, so its likes and lists still match", async () => {
  const { MUSICS_DIR } = await import("../src/lib/musics-dir");
  // Writes go only into the throwaway folder; anything else is the user's music.
  expect(MUSICS_DIR.startsWith(dataDir)).toBe(true);
  await fs.mkdir(MUSICS_DIR, { recursive: true });
  await fs.writeFile(path.join(MUSICS_DIR, "Song - Artist.m4a"), Buffer.from([1, 2, 3]));
  await fs.writeFile(path.join(MUSICS_DIR, "Song - Artist.jpg"), Buffer.from([4, 5]));
  await fs.writeFile(
    path.join(MUSICS_DIR, ".turkify-meta.json"),
    JSON.stringify({
      "Song - Artist.m4a": {
        title: "Song",
        artist: "Artist",
        album: "Album",
        origin: "youtube",
        coverFile: "Song - Artist.jpg",
        externalId: "youtube-abc123",
        libraryId: "lib-0001",
        updatedAt: 1,
      },
    }),
  );
  await withGateway(async (base, token) => {
    const response = await fetch(`${base}/api/media/list`, {
      headers: { Cookie: `turkify_lan=${token}` },
    });
    expect(response.status).toBe(200);
    const [item] = (await response.json()) as Record<string, unknown>[];
    expect(item).toMatchObject({
      fileName: "Song - Artist.m4a",
      title: "Song",
      artist: "Artist",
      album: "Album",
      origin: "youtube",
      coverFile: "Song - Artist.jpg",
      externalId: "youtube-abc123",
      libraryId: "lib-0001",
    });
  });
});

