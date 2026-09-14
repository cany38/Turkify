import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { chromium } from "@playwright/test";

const data = await mkdtemp(path.resolve("../.smoke-"));
const socket = net.createServer();
await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const url = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
  env: { ...process.env, TURKIFY_DATA_DIR: data, TURKIFY_INSTANCE: "synthetic-smoke", NEXT_TELEMETRY_DISABLED: "1" },
  stdio: "ignore",
});
let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`${url}/api/server`);
      if ((await response.json()).instance === "synthetic-smoke") { ready = true; break; }
    } catch { /* Wait only for the process started above. */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(ready, "isolated server ready");
  assert.equal((await fetch(`${url}/api/library`, { method: "POST", headers: { Origin: "https://example.org" } })).status, 403);
  assert.equal((await fetch(`${url}/api/server/stop`, { method: "POST", headers: { Origin: url } })).status, 404);
  const media = await (await fetch(`${url}/api/media/list`)).json();
  assert.deepEqual(media, []);
  browser = await chromium.launch({ headless: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await page.getByRole("main").waitFor();
    assert.ok(await page.getByRole("button").count());
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("Smoke passed: isolated empty library, shutdown absent, cross-origin blocked, desktop/mobile DOM, no page errors.");
} finally {
  await browser?.close();
  const closed = new Promise((resolve) => child.once("exit", resolve));
  if (child.exitCode === null) { child.kill(); await closed; }
  await rm(data, { recursive: true, force: true });
}
