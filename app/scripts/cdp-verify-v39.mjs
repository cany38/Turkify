/**
 * v39 verification: rapid open/close/reopen cycles with real touch synthesis.
 * Three rounds; each must reopen on the FIRST tap after an immediate close.
 *
 * Usage: node cdp-verify-v39.mjs
 */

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
  const btnPos = async () =>
    JSON.parse(await evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Tam ekran oynatıcıyı aç');
      const r = b.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    })()`));
  const chevPos = async () =>
    JSON.parse(await evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Oynatıcıyı kapat');
      const r = b.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
    })()`));
  const tap = async (p) => {
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y, id: 0 }] });
    await sleep(50);
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const isOpen = async () =>
    evaluate(`JSON.stringify({ open: Boolean(document.querySelector('[role="dialog"].fixed')) })`);

  for (let round = 1; round <= 3; round += 1) {
    let p = await btnPos();
    await tap(p);
    await sleep(600);
    const opened = await isOpen();
    const c = await chevPos();
    await tap(c);
    await sleep(100); // close, then IMMEDIATELY
    p = await btnPos();
    await tap(p);
    await sleep(150);
    const reopened = await isOpen();
    const verdict = reopened.includes('"open":true') ? "TEK TAPLA AÇILDI ✓" : "AÇILMADI ✗";
    console.log(`tur ${round}: açıldı=${opened} | kapat+hemen tap → ${verdict}`);
    if (reopened.includes('"open":true')) {
      const c2 = await chevPos();
      if (c2) { await tap(c2); await sleep(500); }
    }
  }
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
