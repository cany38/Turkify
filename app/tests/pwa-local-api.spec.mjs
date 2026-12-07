import assert from "node:assert/strict";
import test from "node:test";

import "./register-ts-resolve.mjs";

async function loadLocalApi() {
  return import("../src/lib/pwa-local-api.ts");
}

function createMemoryRepository() {
  const records = new Map();
  return {
    async list() {
      return [...records.values()];
    },
    async save(fileName, blob) {
      const record = {
        id: "pwa-track-1",
        fileName,
        blob,
        size: blob.size,
        modifiedAt: 1234,
      };
      records.set(fileName, record);
      return record;
    },
    async delete(fileName) {
      return records.delete(fileName);
    },
  };
}

test("PWA local API rejects catalog downloads without contacting the server", async () => {
  const localApi = await loadLocalApi();
  let serverCalls = 0;
  const runtimeFetch = localApi?.createPwaRuntimeFetch(async () => {
    serverCalls += 1;
    return new Response("server");
  }, createMemoryRepository());

  const response = await runtimeFetch?.("https://turkify.example/api/download", {
    method: "POST",
  });

  assert.equal(response?.status, 501);
  assert.equal(serverCalls, 0);
});

test("PWA local API stores imported audio, lists it after reload, and deletes it", async () => {
  const localApi = await loadLocalApi();
  const repository = createMemoryRepository();
  const runtimeFetch = localApi?.createPwaRuntimeFetch(
    async () => new Response("unexpected server request", { status: 500 }),
    repository,
    { createObjectUrl: () => "blob:pwa/received.m4a" },
  );
  assert.equal(typeof runtimeFetch, "function");

  const audio = new Blob([new Uint8Array(2048)], { type: "audio/mp4" });
  const saved = await runtimeFetch(
    "https://turkify.example/api/media/save?name=received.m4a",
    { method: "POST", body: audio },
  );
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), {
    saved: true,
    skipped: false,
    name: "received.m4a",
  });

  const listed = await runtimeFetch("https://turkify.example/api/media/list");
  assert.deepEqual(await listed.json(), [
    {
      duration: 0,
      fileName: "received.m4a",
      title: "received",
      artist: "",
      album: "",
      libraryId: "pwa-track-1",
      size: 2048,
      modifiedAt: 1234,
      objectUrl: "blob:pwa/received.m4a",
    },
  ]);

  const removed = await runtimeFetch("https://turkify.example/api/media/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fileName: "received.m4a" }),
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { deleted: true });
  assert.deepEqual(await repository.list(), []);
});

test("PWA local API leaves hosted search requests on HTTPS", async () => {
  const localApi = await loadLocalApi();
  let requestedUrl = "";
  const runtimeFetch = localApi?.createPwaRuntimeFetch(async (input) => {
    requestedUrl = String(input);
    return Response.json({ results: [] });
  }, createMemoryRepository());

  const response = await runtimeFetch?.(
    "https://turkify.example/api/search?q=metallica",
  );

  assert.equal(response?.status, 200);
  assert.equal(requestedUrl, "https://turkify.example/api/search?q=metallica");
});

test("PWA local API accepts wide audio formats and chunked video uploads", async () => {
  const localApi = await loadLocalApi();
  const records = new Map();
  let seq = 0;
  const repository = {
    async list() {
      return [...records.values()];
    },
    async save(fileName, blob) {
      seq += 1;
      const record = {
        id: `pwa-track-${seq}`,
        fileName,
        blob,
        size: blob.size,
        modifiedAt: 5678,
      };
      records.set(fileName, record);
      return record;
    },
    async delete(fileName) {
      return records.delete(fileName);
    },
  };
  const runtimeFetch = localApi?.createPwaRuntimeFetch(
    async () => new Response("unexpected server request", { status: 500 }),
    repository,
    { createObjectUrl: (blob) => `blob:pwa/${blob.size}` },
  );
  assert.equal(typeof runtimeFetch, "function");

  const wavRes = await runtimeFetch("https://turkify.example/api/media/save?name=sample.wav", {
    method: "POST",
    body: new Blob([new Uint8Array(64)], { type: "audio/wav" }),
  });
  assert.equal(wavRes.status, 200);

  const part1 = new Uint8Array([1, 2, 3, 4]);
  const part2 = new Uint8Array([5, 6, 7]);
  const c1 = await runtimeFetch(
    "https://turkify.example/api/media/save?name=movie.mp4&uploadId=u1&chunkIndex=0&totalChunks=2&video=1",
    { method: "POST", body: part1 },
  );
  assert.equal(c1.status, 200);
  assert.equal((await c1.json()).partial, true);

  const c2 = await runtimeFetch(
    "https://turkify.example/api/media/save?name=movie.mp4&uploadId=u1&chunkIndex=1&totalChunks=2&video=1",
    { method: "POST", body: part2 },
  );
  assert.equal(c2.status, 200);
  assert.deepEqual(await c2.json(), {
    saved: true,
    skipped: false,
    name: "movie.mp4",
  });

  const listed = await (await runtimeFetch("https://turkify.example/api/media/list")).json();
  const wavItem = listed.find((item) => item.fileName === "sample.wav");
  const mp4Item = listed.find((item) => item.fileName === "movie.mp4");
  assert.equal(wavItem.video, undefined);
  assert.equal(mp4Item.video, true);
  assert.equal(mp4Item.size, 7);
});

test("PWA local API deletes video files together with their metadata records", async () => {
  const localApi = await loadLocalApi();
  for (const ext of ["mp4", "mkv", "mov", "webm"]) {
    const repository = createMemoryRepository();
    const runtimeFetch = localApi?.createPwaRuntimeFetch(
      async () => new Response("unexpected server request", { status: 500 }),
      repository,
      { createObjectUrl: () => `blob:pwa/clip.${ext}` },
    );
    assert.equal(typeof runtimeFetch, "function");
    const fileName = `clip.${ext}`;
    const saved = await runtimeFetch(
      `https://turkify.example/api/media/save?name=${fileName}&video=1`,
      { method: "POST", body: new Blob([new Uint8Array(32)], { type: "video/mp4" }) },
    );
    assert.equal(saved.status, 200);
    const stored = (await repository.list())[0];
    stored.meta = {
      title: "Clip",
      artist: "Camera",
      album: "Videos",
      duration: 1,
      video: true,
    };

    const before = await (await runtimeFetch("https://turkify.example/api/media/list")).json();
    assert.equal(before.length, 1);
    assert.equal(before[0].fileName, fileName);
    if (ext === "mp4") assert.equal(before[0].video, true);

    const removed = await runtimeFetch("https://turkify.example/api/media/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName }),
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { deleted: true });
    assert.deepEqual(await repository.list(), []);
    assert.deepEqual(
      await (await runtimeFetch("https://turkify.example/api/media/list")).json(),
      [],
    );
  }
});
