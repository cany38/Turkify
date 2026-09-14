/**
 * Installs playbackRate + remix-storage write interceptors in the app WebView
 * and either dumps the collected log on demand or runs a scripted repro.
 *
 * Usage:
 *   node cdp-instrument.mjs --install   (idempotent)
 *   node cdp-instrument.mjs --log       (dump collected entries)
 *   node cdp-instrument.mjs --repro     (scripted UI repro, needs a playing track)
 */

const ENDPOINT = "http://127.0.0.1:9222";

async function getPageWsUrl() {
  const res = await fetch(`${ENDPOINT}/json`);
  const pages = await res.json();
  const page = pages.find((p) => p.type === "page" && p.url.includes("localhost"));
  if (!page) throw new Error("Turkify WebView page not found. Is the app open?");
  return page.webSocketDebuggerUrl;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.onopen = () => resolve({
      send: (method, params = {}) =>
        new Promise((res2, rej2) => {
          const id = ++seq;
          pending.set(id, { res2, rej2 });
          ws.send(JSON.stringify({ id, method, params }));
        }),
      close: () => ws.close(),
    });
    ws.onerror = (e) => reject(new Error("WS error: " + (e.message ?? "unknown")));
    ws.onmessage = (event) => {
      const msg = JSON.parse(typeof event.data === "string" ? event.data : "");
      if (msg.id && pending.has(msg.id)) {
        const { res2, rej2 } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej2(new Error(JSON.stringify(msg.error)));
        else res2(msg.result);
      }
    };
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error("Page exception: " + JSON.stringify(result.exceptionDetails).slice(0, 400));
  }
  return result.result.value;
}

const INSTALL = `(() => {
  if (window.__turkifyHook) return "already";
  window.__turkifyHook = true;
  const logs = [];
  window.__turkifyRateLog = logs;
  const stamp = () => new Date().toISOString().slice(11, 23);
  const short = (stack) => (stack ?? "").split("\\n").slice(2, 5).map((s) => s.trim().replace(/^at /, "").split(/[\\\\/]/).pop()).join(" <- ");
  const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "playbackRate");
  Object.defineProperty(HTMLMediaElement.prototype, "playbackRate", {
    configurable: true,
    get() { return desc.get.call(this); },
    set(v) {
      logs.push({ t: stamp(), kind: "rate", v, paused: this.paused, src: (this.currentSrc || this.src || "").slice(-45), at: short(new Error().stack) });
      return desc.set.call(this, v);
    },
  });
  const origSet = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    if (typeof k === "string" && k.includes("remix")) {
      logs.push({ t: stamp(), kind: "store", k, v: String(v).slice(0, 120), at: short(new Error().stack) });
    }
    return origSet.call(this, k, v);
  };
  return "installed";
})()`;

const LOG = `JSON.stringify({ n: window.__turkifyRateLog?.length ?? -1, entries: (window.__turkifyRateLog ?? []).slice(-60) })`;

const REPRO = `(() => {
  const out = {};
  const btns = [...document.querySelectorAll("button")];
  const byLabel = (label) => btns.find((b) => (b.getAttribute("aria-label") ?? "").trim() === label);
  out.h1 = document.querySelector("h1")?.textContent ?? null;
  out.playCandidates = btns.filter((b) => (b.getAttribute("aria-label") ?? "").includes("parçasını çal")).length;
  out.remixBtn = Boolean(byLabel("Remix ayarları"));
  out.presetNormal = Boolean(byLabel("Normal"));
  return JSON.stringify(out);
})()`;

const CLICK = (label) => `(() => {
  const target = ${JSON.stringify(label)};
  const btn = [...document.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") ?? "").trim() === target ||
    (b.textContent ?? "").trim() === target);
  if (!btn) return "NOT FOUND: " + target;
  btn.click();
  return "clicked: " + target;
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mode = process.argv[2] ?? "--log";
  const cdp = await connect(await getPageWsUrl());
  if (mode === "--install") {
    console.log(await evaluate(cdp, INSTALL));
  } else if (mode === "--log") {
    console.log(await evaluate(cdp, LOG));
  } else if (mode === "--survey") {
    console.log(await evaluate(cdp, REPRO));
  } else if (mode === "--click") {
    console.log(await evaluate(cdp, CLICK(process.argv[3] ?? "")));
  } else if (mode === "--repro") {
    console.log("open panel:", await evaluate(cdp, CLICK("Remix ayarları")));
    await sleep(400);
    console.log("slowed:", await evaluate(cdp, CLICK("Slowed + Reverb")));
    await sleep(1500);
    console.log("normal:", await evaluate(cdp, CLICK("Normal")));
    await sleep(1500);
    console.log((await evaluate(cdp, LOG)).slice(0, 4000));
  }
  cdp.close();
}

main().catch((error) => {
  console.error("PROBE FAILED:", error.message);
  process.exit(1);
});
