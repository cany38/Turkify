/**
 * v28 verification: audio-output route, device chip, logo wordmark, control
 * icon sizes on the now-playing sheet.
 *
 * Usage: node cdp-verify-v28.mjs
 */

import { writeFileSync } from "node:fs";

const ENDPOINT = "http://127.0.0.1:9222";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const res = await fetch(`${ENDPOINT}/json`);
  const pages = await res.json();
  const page = pages.find((p) => p.type === "page");
  if (!page) throw new Error("WebView page not found");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((r) => {
      const id = ++seq;
      pending.set(id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const msg = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (msg.result?.exceptionDetails) {
      return "EXC:" + JSON.stringify(msg.result.exceptionDetails).slice(0, 200);
    }
    return msg.result?.result?.value;
  };

  console.log("audio-output api:", await evaluate(`(async () => {
    const r = await fetch('/api/audio-output', { cache: 'no-store' });
    return JSON.stringify({ status: r.status, body: await r.text() });
  })()`));

  console.log("open:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Tam ekran oynatıcıyı aç');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(1200);

  console.log("chip/logo/icons:", await evaluate(`(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    if (!sheet) return 'no-sheet';
    const chip = [...sheet.querySelectorAll('div')].find(d => d.className.includes('text-[#4C9EF8]'));
    const word = [...sheet.querySelectorAll('span')].find(s => s.textContent === 'Turkify');
    const widths = [...sheet.querySelectorAll('button svg')].map(s => Math.round(s.getBoundingClientRect().width));
    return JSON.stringify({
      chip: chip ? chip.textContent.trim() || '(bos)' : 'yok',
      wordmark: word ? String(getComputedStyle(word).color) : 'yok',
      biggestIcon: Math.max(...widths),
    });
  })()`));

  const shot = await send("Page.captureScreenshot", { format: "png" });
  if (shot.result?.data) {
    writeFileSync("now-playing-v28.png", Buffer.from(shot.result.data, "base64"));
    console.log("screenshot saved");
  }
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
