/**
 * Trash-policy verification: liked tab hides the trash, the all tab shows it,
 * the trash opens the confirm dialog, and cancel keeps the library intact.
 *
 * Usage: node cdp-verify-trash.mjs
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

  const trashCount = () =>
    evaluate(`JSON.stringify({
      likedTab: document.querySelector('[role="tab"][aria-selected="true"]')?.textContent ?? null,
      trash: [...document.querySelectorAll('button')].filter(b => (b.getAttribute('aria-label') ?? '').includes('Kitaplıktan kaldır')).length,
      files: JSON.parse(localStorage.getItem('turkify:library:v1') ?? '{}').likedIds?.length ?? -1,
    })`);

  console.log("home (liked tab default):", await trashCount());

  console.log("switch to all:", await evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role="tab"]')].find(t => t.textContent.trim() === 'Tüm parçalar');
    if (!tab) return 'NOT FOUND';
    tab.click();
    return 'ok';
  })()`));
  await sleep(800);
  console.log("all tab:", await trashCount());

  console.log("click first trash:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '').includes('Kitaplıktan kaldır'));
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(600);
  console.log("dialog:", await evaluate(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    const cancel = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Vazgeç');
    return JSON.stringify({
      open: Boolean(dlg),
      title: dlg?.querySelector('h2')?.textContent?.slice(0, 50) ?? null,
      messageOk: dlg?.textContent.includes('geri alınamaz') ?? false,
      cancelPresent: Boolean(cancel),
    });
  })()`));
  const shot = await send("Page.captureScreenshot", { format: "png" });
  if (shot.result?.data) {
    writeFileSync("trash-confirm.png", Buffer.from(shot.result.data, "base64"));
    console.log("screenshot saved");
  }

  console.log("cancel:", await evaluate(`(() => {
    const cancel = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Vazgeç');
    if (!cancel) return 'NOT FOUND';
    cancel.click();
    return 'ok';
  })()`));
  await sleep(600);
  console.log("after cancel:", await evaluate(`JSON.stringify({
    dialogGone: !document.querySelector('[role="dialog"][aria-modal="true"]'),
    trashStill: [...document.querySelectorAll('button')].filter(b => (b.getAttribute('aria-label') ?? '').includes('Kitaplıktan kaldır')).length,
  })`));
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
