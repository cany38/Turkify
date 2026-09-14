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

