/**
 * Like-button verification on the now-playing sheet: toggles the heart and
 * confirms the likedIds array in storage and the heart colour react.
 *
 * Usage: node cdp-verify-like.mjs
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
      return "EXC:" + JSON.stringify(msg.result.exceptionDetails).slice(0, 200);
    }
    return msg.result?.result?.value;
  };

  console.log("open:", await evaluate(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') ?? '') === 'Tam ekran oynatıcıyı aç');
    if (!b) return 'NOT FOUND';
    b.click();
    return 'ok';
  })()`));
  await sleep(900);

  const probe = `(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    if (!sheet) return JSON.stringify({ error: 'no-sheet' });
    const heart = [...sheet.querySelectorAll('button')].find(b => {
      const l = b.getAttribute('aria-label') ?? '';
      return l.includes('Beğen') || l.includes('Beğenilenleri') || l.includes('beğen') || l.toLowerCase().includes('like');
    });
    if (!heart) return JSON.stringify({ error: 'heart-not-found', labels: [...sheet.querySelectorAll('button')].map(b => b.getAttribute('aria-label')).filter(Boolean).slice(0, 10) });
    const lib = JSON.parse(localStorage.getItem('turkify:library:v1') ?? '{}');
    const icon = heart.querySelector('svg');
    return JSON.stringify({
      aria: heart.getAttribute('aria-label'),
      ariaPressed: heart.getAttribute('aria-pressed'),
      color: icon ? getComputedStyle(icon).color : null,
      likedCount: (lib.likedIds ?? []).length,
    });
  })()`;

  console.log("before:", await evaluate(probe));
  console.log("toggle:", await evaluate(`(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    const heart = [...sheet.querySelectorAll('button')].find(b => {
      const l = b.getAttribute('aria-label') ?? '';
      return l.includes('Beğen') || l.includes('beğen') || l.toLowerCase().includes('like');
    });
    heart.click();
    return 'clicked';
  })()`));
  await sleep(600);
  console.log("after:", await evaluate(probe));
  console.log("toggle back:", await evaluate(`(() => {
    const sheet = document.querySelector('[role="dialog"].fixed');
    const heart = [...sheet.querySelectorAll('button')].find(b => {
      const l = b.getAttribute('aria-label') ?? '';
      return l.includes('Beğen') || l.includes('beğen') || l.toLowerCase().includes('like');
    });
    heart.click();
    return 'clicked';
  })()`));
  await sleep(600);
  console.log("restored:", await evaluate(probe));
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
