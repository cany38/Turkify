/**
 * v34 verification: new playbar layout, sheet ⋯ opens an in-sheet menu
 * (no like row, sheet stays open), remix opens without closing the sheet.
 *
 * Usage: node cdp-verify-menu.mjs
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
  const screenshot = async (file) => {
    const msg = await send("Page.captureScreenshot", { format: "png" });
    if (msg.result?.data) {
      writeFileSync(file, Buffer.from(msg.result.data, "base64"));
      return "saved " + file;
    }
    return "screenshot failed";
  };

  const sheetOpen = () =>
    evaluate(`JSON.stringify({ sheet: Boolean(document.querySelector('[role="dialog"].fixed')) })`);

  // 1. Playbar layout: info row + controls row + seek row inside the bar.
  console.log("playbar:", await evaluate(`(() => {
    const bar = document.querySelector('[aria-label*="çalar" i], [role="region"]');
    const seekMobile = Boolean(document.getElementById('seek-mobile'));
    const marquee = Boolean(document.querySelector('.plk-marquee'));
    const blur = document.querySelector('.backdrop-blur-md');
    return JSON.stringify({ seekMobile, marquee, translucentBar: Boolean(blur) });
  })()`));

  // 2. Open sheet, press ⋯ → menu must appear inside the sheet, sheet stays.
  console.log("open sheet:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Tam ekran oynatıcıyı aç');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(800);
  console.log("sheet:", await sheetOpen());
  console.log("dots:", await evaluate(`(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    const b = [...sheet.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Üç nokta menü' || (x.getAttribute('aria-label') ?? '') === 'Parça menüsü');
    if (!b) return 'dots NOT FOUND';
    b.click();
    return 'clicked';
  })()`));
  await sleep(500);
  console.log("in-sheet menu:", await evaluate(`(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    if (!sheet) return 'SHEET GONE (bug)';
    const panel = sheet.querySelector('[role="dialog"][aria-label*="menü" i]');
    const rows = panel ? [...panel.querySelectorAll('button, div')].map(x => x.textContent.trim()).filter(Boolean) : [];
    const hasLike = panel ? [...panel.querySelectorAll('button')].some(b => (b.getAttribute('aria-pressed') !== null) || b.querySelector('svg')?.getAttribute('class')?.includes('FF6B81')) : false;
    return JSON.stringify({ menuOpen: Boolean(panel), rows: rows.slice(0, 6), likeRowInMenu: hasLike });
  })()`));
  console.log(await screenshot("v34-menu.png"));

  // 3. Remix button: sheet must stay open while the remix panel appears.
  console.log("close menu:", await evaluate(`(() => {
    document.body.click();
    return 'ok';
  })()`));
  await sleep(400);
  console.log("remix click:", await evaluate(`(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    if (!sheet) return 'sheet gone?';
    const b = [...sheet.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Remix ayarları');
    if (!b) return 'remix NOT FOUND';
    b.click();
    return 'clicked';
  })()`));
  await sleep(600);
  console.log("remix state:", await evaluate(`(() => {
    const sheet = Boolean(document.querySelector('[role="dialog"].fixed'));
    const remix = Boolean(document.getElementById('remix-title'));
    return JSON.stringify({ sheetStillOpen: sheet, remixPanelOpen: remix });
  })()`));
  console.log(await screenshot("v34-remix.png"));

  // 4. Close remix + sheet.
  await evaluate(`(() => { const el = document.getElementById('remix-title'); document.body.click(); return 1; })()`);
  await sleep(300);
  console.log("chevron close:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Oynatıcıyı kapat');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(600);
  console.log("final:", await sheetOpen());
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
