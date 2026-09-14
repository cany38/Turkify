/**
 * Device download check: counts uuid-named downloads (the phone downloader's
 * naming) per extension inside the Musics folder, via the native bridge.
 *
 * Usage: node cdp-check-downloads.mjs
 */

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
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    }
  };
  const ev = (expression) =>
    new Promise((r) => {
      const id = ++seq;
      pending.set(id, r);
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    });

  const expression = `(async () => {
    const raw = await (await fetch('/api/media/list', { cache: 'no-store' })).text();
    const data = JSON.parse(raw);
    const arr = Array.isArray(data) ? data : (data.files ?? data.tracks ?? []);
    const names = arr.map((f) => (typeof f === 'string' ? f : (f.fileName ?? f.name ?? '')));
    const uuid = names.filter((n) => /^[0-9a-f]{32}\\./.test(n));
    const byExt = {};
    for (const n of uuid) {
      const ext = n.split('.').pop();
      byExt[ext] = (byExt[ext] ?? 0) + 1;
    }
    const titles = arr
      .filter((f) => typeof f !== 'string' && /^[0-9a-f]{32}\\./.test(f.fileName ?? ''))
      .map((f) => ({ fileName: f.fileName, title: f.title, hasCover: Boolean(f.coverFile) }));
    return JSON.stringify({ total: names.length, uuidCount: uuid.length, byExt, titles });
  })()`;

  const result = await ev(expression);
  if (result.result?.value === undefined) {
    console.log("EXCEPTION:", JSON.stringify(result.exceptionDetails)?.slice(0, 400));
  } else {
    console.log(JSON.stringify(JSON.parse(result.result.value), null, 1));
  }
  ws.close();
}

main().catch((error) => {
  console.error("FAIL:", error.message);
  process.exit(1);
});
