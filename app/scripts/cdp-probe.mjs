/**
 * Turkify remix debug probe: connects to the app WebView over CDP and either
 * dumps state (`--dump`) or runs a scripted remix repro (`--repro`).
 *
 * Usage:
 *   node cdp-probe.mjs --dump
 *   node cdp-probe.mjs --repro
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
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error("Page exception: " + JSON.stringify(result.exceptionDetails).slice(0, 400));
  }
  return result.result.value;
}

const STATE_SNIPPET = `(() => {
  const audios = [...document.querySelectorAll("audio, video")].map((el) => ({
    tag: el.tagName.toLowerCase(),
    paused: el.paused,
    rate: el.playbackRate,
    src: (el.currentSrc || el.src || "").slice(0, 90),
    readyState: el.readyState,
  }));
  let ctx = null;
  try {
    ctx = window.__turkifyDebugCtxState ?? null;
  } catch {}
  return {
    storedRemix: localStorage.getItem("turkify:remix:v1"),
    trackRemix: localStorage.getItem("turkify:track-remix:v1"),
    audios,
    media: navigator.mediaSession ? { playing: undefined } : null,
  };
})()`;

function log(tag, value) {
  console.log(`[${new Date().toISOString().slice(11, 23)}] ${tag}:`);
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

async function main() {
  const mode = process.argv[2] ?? "--dump";
  const cdp = await connect(await getPageWsUrl());
  if (mode === "--dump") {
    const state = await evaluate(cdp, STATE_SNIPPET);
    log("STATE", state);
    cdp.close();
    return;
  }
  if (mode === "--repro") {
    // Drive the panel exactly like a user: open remix, press Slowed, wait,
    // press Normal, sample the live element rate every 300 ms in between.
    const clickByLabel = (label) => `(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === ${JSON.stringify(label)});
      if (!btn) return "NOT FOUND: " + ${JSON.stringify(label)};
      btn.click();
      return "clicked";
    })()`;

    log("BEFORE", await evaluate(cdp, STATE_SNIPPET));
    log("OPEN PANEL", await evaluate(cdp, clickByLabel("Remix ayarları")));
    await new Promise((r) => setTimeout(r, 500));
    log("SLOWED", await evaluate(cdp, clickByLabel("Slowed + Reverb")));
    const samples = [];
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      samples.push(await evaluate(cdp, `(() => {
        const el = document.querySelector("audio, video");
        return { t: Date.now() % 100000, rate: el ? el.playbackRate : null, stored: localStorage.getItem("turkify:remix:v1") };
      })()`));
    }
    log("SAMPLES AFTER SLOWED", samples);
    log("NORMAL", await evaluate(cdp, clickByLabel("Normal")));
    const samples2 = [];
    for (let i = 0; i < 15; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      samples2.push(await evaluate(cdp, `(() => {
        const el = document.querySelector("audio, video");
        return { t: Date.now() % 100000, rate: el ? el.playbackRate : null, paused: el ? el.paused : null, stored: localStorage.getItem("turkify:remix:v1") };
      })()`));
    }
    log("SAMPLES AFTER NORMAL", samples2);
    log("AFTER", await evaluate(cdp, STATE_SNIPPET));
    cdp.close();
    return;
  }
  throw new Error("Unknown mode: " + mode);
}

main().catch((error) => {
  console.error("PROBE FAILED:", error.message);
  process.exit(1);
});
