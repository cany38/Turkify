/**
 * Now-playing sheet device verification: opens the sheet from the mini bar,
 * captures a screenshot, closes it via the chevron, and reports DOM state.
 *
 * Usage: node cdp-verify-sheet.mjs
 */

import { writeFileSync } from "node:fs";

const ENDPOINT = "http://127.0.0.1:9222";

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
  const screenshot = async (file) => {
    const msg = await send("Page.captureScreenshot", { format: "png" });
    if (msg.result?.data) {
      writeFileSync(file, Buffer.from(msg.result.data, "base64"));
      return `saved ${file}`;
    }
    return "screenshot failed: " + JSON.stringify(msg.error ?? {}).slice(0, 120);
  };

  console.log("mini bar button:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Tam ekran oynatıcıyı aç');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'clicked';
  })()`));
  await new Promise((r) => setTimeout(r, 900));
  console.log("sheet open state:", await evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"][aria-label*="çalar" i], [role="dialog"].fixed');
    const chevron = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Oynatıcıyı kapat');
    return JSON.stringify({ dialogOpen: Boolean(dialog), chevronPresent: Boolean(chevron) });
  })()`));
  console.log(await screenshot("now-playing-open.png"));

  console.log("chevron:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Oynatıcıyı kapat');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'clicked';
  })()`));
  await new Promise((r) => setTimeout(r, 700));
  console.log("after close:", await evaluate(`JSON.stringify({
    dialogGone: !document.querySelector('[role="dialog"].fixed'),
    chevronGone: ![...document.querySelectorAll('button')].some(x => (x.getAttribute('aria-label') ?? '') === 'Oynatıcıyı kapat')
  })`));
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
