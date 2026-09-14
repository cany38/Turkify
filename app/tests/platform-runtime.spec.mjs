import assert from "node:assert/strict";
import test from "node:test";

async function loadRuntimeModule() {
  try {
    return await import("../src/lib/platform-runtime.ts");
  } catch {
    return null;
  }
}

test("Android handles only local Turkify API calls through the native bridge", async () => {
  const runtime = await loadRuntimeModule();

  assert.equal(runtime?.classifyRuntimeRequest("android", "/api/download"), "native");
  assert.equal(
    runtime?.classifyRuntimeRequest("android", "https://i.ytimg.com/example.jpg"),
    "http",
  );
  assert.equal(runtime?.classifyRuntimeRequest("server", "/api/download"), "http");
});

