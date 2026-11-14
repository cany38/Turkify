import assert from "node:assert/strict";
import test from "node:test";

async function loadBootstrapModule() {
  try {
    return await import("../src/mobile/bootstrap.ts");
  } catch {
    return null;
  }
}

test("Android dispatches Turkify API requests to the injected native bridge", async () => {
  const bootstrap = await loadBootstrapModule();
  const nativeCalls = [];
  const httpCalls = [];
  const nativeBridge = {
    async request(request) {
      nativeCalls.push(request);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "ready" }),
      };
    },
  };
  const httpFetch = async (input) => {
    httpCalls.push(String(input));
    return new Response("external", { status: 200 });
  };

  const runtimeFetch = bootstrap?.createRuntimeFetch(
    "android",
    httpFetch,
    nativeBridge,
  );
  assert.equal(typeof runtimeFetch, "function");

  const nativeResponse = await runtimeFetch("/api/server", {
    headers: { Accept: "application/json" },
  });
  assert.deepEqual(nativeCalls, [
    {
      url: "/api/server",
      method: "GET",
      headers: { accept: "application/json" },
      body: null,
    },
  ]);
  assert.deepEqual(await nativeResponse.json(), { state: "ready" });
  assert.deepEqual(httpCalls, []);

  const externalResponse = await runtimeFetch("https://i.ytimg.com/cover.jpg");
  assert.equal(await externalResponse.text(), "external");
  assert.deepEqual(httpCalls, ["https://i.ytimg.com/cover.jpg"]);
});

test("Android base64-encodes binary Blob and Uint8Array bodies for native bridge uploads", async () => {
  const bootstrap = await loadBootstrapModule();
  const nativeCalls = [];
  const nativeBridge = {
    async request(request) {
      nativeCalls.push(request);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ saved: true }),
      };
    },
  };
  const runtimeFetch = bootstrap?.createRuntimeFetch(
    "android",
    async () => new Response("unexpected", { status: 500 }),
    nativeBridge,
  );
  assert.equal(typeof runtimeFetch, "function");

  const payload = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x7f, 0x80, 0xff]);
  const blobRes = await runtimeFetch("/api/media/save?name=clip.wav", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Blob([payload], { type: "audio/wav" }),
  });
  assert.equal(blobRes.status, 200);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].headers["x-turkify-body-encoding"], "base64");
  assert.deepEqual(Buffer.from(nativeCalls[0].body, "base64"), Buffer.from(payload));

  const typedRes = await runtimeFetch("/api/media/save?name=clip.mp4&video=1", {
    method: "POST",
    body: payload,
  });
  assert.equal(typedRes.status, 200);
  assert.equal(nativeCalls.length, 2);
  assert.equal(nativeCalls[1].headers["x-turkify-body-encoding"], "base64");
  assert.deepEqual(Buffer.from(nativeCalls[1].body, "base64"), Buffer.from(payload));
});

