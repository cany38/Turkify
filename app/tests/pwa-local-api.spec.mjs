import assert from "node:assert/strict";
import test from "node:test";

async function loadLocalApi() {
  try {
    return await import("../src/lib/pwa-local-api.ts");
  } catch {
    return null;
  }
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
