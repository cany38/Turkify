/**
 * Codec chip vs source badge size comparison on the liked list.
 *
 * Usage: node cdp-verify-v37.mjs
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
      return "EXC:" + JSON.stringify(msg.result.exceptionDetails).slice(0, 250);
    }
    return msg.result?.result?.value;
  };
  const shot = async (file) => {
    const msg = await send("Page.captureScreenshot", { format: "png" });
    if (msg.result?.data) {
      writeFileSync(file, Buffer.from(msg.result.data, "base64"));
      return "saved " + file;
    }
    return "screenshot failed";
  };

  console.log("nav Beğeniler:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('nav button')].find(x => (x.textContent ?? '').includes('Beğeniler'));
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(900);
  await evaluate(`(() => {
    const first = document.querySelector('li img');
    if (first) first.scrollIntoView({ block: 'center' });
    return 1;
  })()`);
  await sleep(400);

  console.log("ölçüler:", await evaluate(`(() => {
    const spans = [...document.querySelectorAll('span')];
    const chip = spans.find(s => /^(OPUS|AAC|MP3|FLAC|WAV)/.test(s.textContent.trim()));
    const badge = spans.find(s => s.textContent.trim() === 'Spotify' || s.textContent.trim() === 'YouTube');
    if (!chip || !badge) return JSON.stringify({ chip: Boolean(chip), badge: Boolean(badge) });
    const cr = chip.getBoundingClientRect();
    const br = badge.getBoundingClientRect();
    const cs = getComputedStyle(chip);
    const bs = getComputedStyle(badge);
    return JSON.stringify({
      chip: { w: Math.round(cr.width), h: Math.round(cr.height), font: cs.fontSize, weight: cs.fontWeight },
      badge: { w: Math.round(br.width), h: Math.round(br.height), font: bs.fontSize, weight: bs.fontWeight },
    });
  })()`));
  console.log(await shot("v7-chips.png"));
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
