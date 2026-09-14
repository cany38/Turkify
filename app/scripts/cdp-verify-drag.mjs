/**
 * Drag-fix verification: short drag springs back, long drag closes, reopen
 * starts clean, chevron closes.
 *
 * Usage: node cdp-verify-drag.mjs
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

  const openSheet = async () => {
    const out = await evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Tam ekran oynatıcıyı aç');
      if (!b) return 'NOT FOUND';
      b.click();
      return 'ok';
    })()`);
    await sleep(700);
    return out;
  };
  const state = async () => {
    const out = await evaluate(`(() => {
      const s = document.querySelector('[role="dialog"].fixed');
      if (!s) return JSON.stringify({ open: false });
      const cs = getComputedStyle(s);
      const m = cs.transform.match(/matrix\\(([^)]+)\\)/);
      const y = m ? Number(m[1].split(',')[5]) : null;
      return JSON.stringify({ open: true, bg: cs.backgroundColor, y });
    })()`);
    try { return JSON.stringify(JSON.parse(out)); } catch { return out; }
  };
  const drag = async (from, to) => {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: 200, y: from, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
    for (let y = from + 40; y <= to; y += 45) {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 200, y, button: "left", buttons: 1, pointerType: "mouse" });
      await sleep(16);
    }
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 200, y: to, button: "left", buttons: 0, pointerType: "mouse" });
  };

  console.log("1) open:", await openSheet());
  console.log("   state:", await state());

  console.log("2) short drag 80px (spring back expected):");
  await drag(250, 330);
  await sleep(700);
  console.log("   state:", await state());

  console.log("3) long drag 400px (close expected):");
  await drag(250, 650);
  await sleep(800);
  console.log("   state:", await state());

  console.log("4) reopen (reset check):", await openSheet());
  console.log("   state:", await state());

  console.log("5) chevron close:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Oynatıcıyı kapat');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(700);
  console.log("   state:", await state());
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
