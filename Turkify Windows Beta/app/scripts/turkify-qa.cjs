/* eslint-disable @typescript-eslint/no-require-imports */
/* global __dirname:readonly, process:readonly, console:readonly, Buffer:readonly, setTimeout:readonly, clearTimeout:readonly, fetch:readonly, require:readonly, module:readonly */
"use strict";

/* Turkify tekrar calistirilabilir Playwright regression scripti.
 * Calisma: app cwd'den `node scripts/turkify-qa.cjs`.
 * TURKIFY_QA_URL varsa o server kullanilir, yoksa 3210'da kendi `next start`
 * acilir ve sadece o kapatilir. Urun build'i bu scriptte yapilmaz.
 */
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve(__dirname, "../.playwright");

const { chromium } = require("@playwright/test");

const PORT = 3210;
const BASE_URL = process.env.TURKIFY_QA_URL || `http://127.0.0.1:${PORT}`;
const ARTIFACT_DIR = path.resolve(__dirname, "../artifacts/turkify-v1");
const REPORT_PATH = path.join(ARTIFACT_DIR, "qa-report.json");
const NAV_TIMEOUT = 15000;
const STEP_TIMEOUT = 8000;
const MEDIA_TIMEOUT = 12000;
const SERVER_READY_TIMEOUT = 30000;

const STORAGE_KEY = "turkify:library:v1";
const LOCALE_STORAGE_KEY = "turkify:locale:v1";

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/* 3 sn, 44100 Hz, 16-bit mono gercek PCM WAV tone uretir. Sahte degil. */
function makeWavBuffer(seconds, freqHz) {
  const sampleRate = 44100;
  const samples = Math.floor(sampleRate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    data.writeInt16LE(Math.floor(v * 16000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function makeDualToneWavBuffer(seconds, freqAHz, freqBHz, ampEach) {
  const sampleRate = 44100;
  const samples = Math.floor(sampleRate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const v =
      ampEach * Math.sin((2 * Math.PI * freqAHz * i) / sampleRate) +
      ampEach * Math.sin((2 * Math.PI * freqBHz * i) / sampleRate);
    const clamped = Math.max(-1, Math.min(1, v));
    data.writeInt16LE(Math.floor(clamped * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function writeFixture(name, buffer) {
  ensureDir(ARTIFACT_DIR);
  const filePath = path.join(ARTIFACT_DIR, name);
  fs.writeFileSync(filePath, buffer);
  return filePath;
}

/* Seviye olcumu icin deterministik genis bantli pembe gurultu uretir.
 * Sabit tohumlu LCG kullanir (Math.random yok), kosular arasi tekrar
 * edilebilir. Beyaz gurultu Paul Kellett tek kutuplu yaklasiklik
 * filtresinden (-3 dB/oktav) gecirilir, DC bloklanir. Sabit genlik
 * zarfi: fade/zayiflama yok, ham pembe gurultu tepe hedefe normalize
 * edilir (kirpma yok). */
function makeLevelNoiseWavBuffer(seconds, peakTarget, seed) {
  const sampleRate = 44100;
  const samples = Math.floor(sampleRate * seconds);
  const raw = new Float32Array(samples);
  let state = seed >>> 0;
  const nextWhite = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const u = state / 4294967296;
    return u * 2 - 1;
  };
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  const warmup = sampleRate * 2;
  for (let i = 0; i < warmup; i += 1) {
    const w = nextWhite();
    b0 = 0.99765 * b0 + w * 0.0990460;
    b1 = 0.96300 * b1 + w * 0.2965164;
    b2 = 0.57000 * b2 + w * 1.0526913;
  }
  let mean = 0;
  for (let i = 0; i < samples; i += 1) {
    const w = nextWhite();
    b0 = 0.99765 * b0 + w * 0.0990460;
    b1 = 0.96300 * b1 + w * 0.2965164;
    b2 = 0.57000 * b2 + w * 1.0526913;
    const p = b0 + b1 + b2 + w * 0.1848;
    raw[i] = p;
    mean += p;
  }
  mean /= samples;
  let maxAbs = 0;
  for (let i = 0; i < samples; i += 1) {
    raw[i] -= mean;
    const a = raw[i] < 0 ? -raw[i] : raw[i];
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? peakTarget / maxAbs : 1;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, raw[i] * scale));
    data.writeInt16LE(Math.floor(clamped * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/* Native Audio davranisini koruyan takip. new Audio DOM'a eklenmez. */
const AUDIO_INIT_SCRIPT = `(() => {
  const OrigAudio = globalThis.Audio;
  globalThis.__qaAudios = globalThis.__qaAudios || [];
  globalThis.__qaTrace = globalThis.__qaTrace || [];
  globalThis.__qaRevokes = globalThis.__qaRevokes || [];
  function WrappedAudio(...args) {
    const el = new OrigAudio(...args);
    const rec = { el, events: [] };
    globalThis.__qaAudios.push(rec);
    for (const name of ["play", "pause", "timeupdate", "loadedmetadata", "ended", "error", "seeked", "volumechange"]) {
      el.addEventListener(name, () => {
        const snap = { name, currentTime: el.currentTime, src: el.currentSrc || el.src || "" };
        rec.events.push(snap);
        globalThis.__qaTrace.push(snap);
      });
    }
    return el;
  }
  WrappedAudio.prototype = OrigAudio.prototype;
  globalThis.Audio = WrappedAudio;
  if (!globalThis.__qaRevokeHooked) {
    globalThis.__qaRevokeHooked = true;
    const origRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = function (u) {
      try { globalThis.__qaRevokes.push(String(u)); } catch (e) { /* yok say */ }
      return origRevoke(u);
    };
  }
})();`;

async function waitServerReady(url) {
  const start = Date.now();
  while (Date.now() - start < SERVER_READY_TIMEOUT) {
    try {
      const res = await fetch(url, { method: "GET" });
      if (res.ok || res.status === 404) return;
    } catch (e) {
      /* henuz acilmadi */
    }
    await sleep(500);
  }
  throw new Error(`server hazir degil: ${url}`);
}

function startOwnServer() {
  const nextBin = path.join(__dirname, "..", "node_modules", "next", "dist", "bin", "next");
  const child = spawn(
    process.execPath,
    [nextBin, "start", "-p", String(PORT), "-H", "127.0.0.1"],
    { cwd: path.resolve(__dirname, ".."), windowsHide: true, stdio: "ignore" },
  );
  return child;
}

function stopServer(child) {
  if (!child || child.killed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch (e) {
        /* yok say */
      }
      resolve();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch (e) {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function readAudioState(page) {
  return page.evaluate(() => {
    const list = globalThis.__qaAudios || [];
    const revokes = globalThis.__qaRevokes || [];
    const trace = globalThis.__qaTrace || [];
    return {
      count: list.length,
      audios: list.map((r) => ({
        paused: r.el.paused,
        muted: r.el.muted,
        volume: r.el.volume,
        currentTime: r.el.currentTime,
        duration: r.el.duration,
        src: r.el.currentSrc || r.el.src || "",
        hasSrcAttr: r.el.hasAttribute("src"),
        events: r.events.map((e) => e.name),
      })),
      revokes: revokes.slice(),
      trace: trace.slice(-40),
    };
  });
}

async function readStoredPayload(page) {
  return page.evaluate((key) => globalThis.localStorage.getItem(key), STORAGE_KEY);
}

async function gotoHome(page) {
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
  await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
}

async function openView(page, navLabel, viewButton) {
  const nav = page.getByRole("navigation", { name: navLabel });
  await nav.getByRole("button", { name: viewButton, exact: true }).click();
}

async function newTrackedContext(browser, options) {
  const context = await browser.newContext(options);
  await context.addInitScript({ content: AUDIO_INIT_SCRIPT });
  return context;
}

/* Adim izleme: raporlamayi zenginlestirir, test mantigini degistirmez.
 * Kullanim: her anlamli adimdan once tracker.step("kisa-ad") cagrilir.
 * step() cagrildiginda onceki adim tamamlanmis sayilir, son adim fail
 * anindaki aktif adimdir. */
function createStepTracker() {
  let currentStep = null;
  const doneSteps = [];
  return {
    step(name) {
      if (currentStep !== null) {
        doneSteps.push(currentStep);
      }
      currentStep = name;
    },
    failedStep() {
      return currentStep;
    },
    completedSteps() {
      return doneSteps.slice();
    },
    finishedSteps() {
      if (currentStep === null) return doneSteps.slice();
      return doneSteps.concat([currentStep]);
    },
  };
}

function stackLines(err, count) {
  const raw = err && err.stack ? String(err.stack) : null;
  if (!raw) return undefined;
  return raw.split("\n").slice(0, count).join("\n");
}

function failResult(name, tracker, evidence, err) {
  const entry = {
    name,
    status: "FAIL",
    error: String(err && err.message ? err.message : err),
    failedStep: tracker.failedStep(),
    completedSteps: tracker.completedSteps(),
    evidence,
  };
  const stack = stackLines(err, 5);
  if (stack) entry.stack = stack;
  return entry;
}

function resolveFullChromiumPath() {
  try {
    const browsersDir = path.resolve(__dirname, "../.playwright");
    const entries = fs.readdirSync(browsersDir, { withFileTypes: true });
    const candidates = entries
      .filter((e) => e.isDirectory() && e.name.startsWith("chromium-") && !e.name.startsWith("chromium_headless_shell-"))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const name of candidates) {
      const exe = path.join(browsersDir, name, "chrome-win64", "chrome.exe");
      if (fs.existsSync(exe)) return exe;
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function main() {
  ensureDir(ARTIFACT_DIR);
  const results = [];
  const push = (entry) => {
    results.push(entry);
  };

  const fullChromiumPath = resolveFullChromiumPath();
  const browserNote = fullChromiumPath
    ? `tam chromium kullanildi: ${fullChromiumPath}`
    : "tam chromium bulunamadi, varsayilan Playwright launch davranisi";

  let ownServer = null;
  const externalUrl = Boolean(process.env.TURKIFY_QA_URL);
  if (!externalUrl) {
    ownServer = startOwnServer();
  }

  const launchOptions = {
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  };
  if (fullChromiumPath) {
    launchOptions.executablePath = fullChromiumPath;
  }
  const browser = await chromium.launch(launchOptions);

  try {
    await waitServerReady(BASE_URL);

    /* Grup 1: responsive layout + console hatalari */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
      const viewports = [
        { name: "desktop", width: 1440, height: 900, shot: "desktop-home.png" },
        { name: "mobile390", width: 390, height: 844, shot: "mobile-390-home.png" },
        { name: "mobile360", width: 360, height: 800, shot: "mobile-360-home.png" },
      ];
      for (const vp of viewports) {
        const context = await newTrackedContext(browser, {
          viewport: { width: vp.width, height: vp.height },
          isMobile: vp.name !== "desktop",
        });
        const page = await context.newPage();
        const problems = [];
        page.on("console", (msg) => {
          if (msg.type() === "error" && !/favicon/i.test(msg.text())) {
            problems.push(`console: ${msg.text()}`);
          }
        });
        page.on("pageerror", (err) => {
          problems.push(`pageerror: ${String(err && err.message ? err.message : err)}`);
        });
        page.on("response", (res) => {
          if (res.status() >= 400 && !/favicon/i.test(res.url())) {
            problems.push(`http${res.status()}: ${res.url()}`);
          }
        });
        tracker.step(`goto-${vp.name}`);
        await gotoHome(page);
        tracker.step(`shot-${vp.name}`);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, vp.shot) });
        tracker.step(`overflow-${vp.name}`);
        const overflow = await page.evaluate(
          () => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth + 1,
        );
        assert.strictEqual(overflow, false, `${vp.name} yatay tasma`);
        if (vp.name !== "desktop") {
          tracker.step(`overlap-${vp.name}`);
          const rects = await page.evaluate(() => {
            const player = document.querySelector('[aria-label="Çalar"]');
            const navEl = document.querySelector('[aria-label="Mobil gezinti"]');
            if (!player || !navEl) return null;
            const a = player.getBoundingClientRect();
            const b = navEl.getBoundingClientRect();
            return { a, b };
          });
          assert.ok(rects, "mobil player/nav rect yok");
          const overlap = !(
            rects.a.bottom <= rects.b.top ||
            rects.b.bottom <= rects.a.top ||
            rects.a.right <= rects.b.left ||
            rects.b.right <= rects.a.left
          );
          assert.strictEqual(overlap, false, `${vp.name} player/nav cakisiyor`);
        }
        evidence[vp.name] = { shot: vp.shot, consoleProblems: problems };
        tracker.step(`console-${vp.name}`);
        assert.deepStrictEqual(problems, [], `${vp.name} console/pageerror`);
        await context.close();
      }
      push({ name: "responsive-layout", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
    } catch (err) {
      push(failResult("responsive-layout", tracker, evidence, err));
    }
    }

    /* Grup 2: navigation + Turkce arama + katalog play enabled */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      tracker.step("goto-home");
      await gotoHome(page);
      tracker.step("open-search");
      await openView(page, "Ana gezinti", "Ara");
      await page.getByRole("heading", { name: "Ara" }).waitFor({ timeout: STEP_TIMEOUT });
      const searchInput = page.getByLabel("Parça ya da sanatçı ara");
      tracker.step("search-upper");
      await searchInput.fill("BEN BÖYLEYIM");
      const lowerHit = page
        .locator('section[aria-labelledby="search-results-title"]')
        .getByText("Ben Böyleyim", { exact: false });
      await lowerHit.first().waitFor({ timeout: STEP_TIMEOUT });
      evidence.turkishUpper = await page
        .locator('section[aria-labelledby="search-results-title"]')
        .getByText(/sonuç/).first()
        .textContent();
      tracker.step("search-accent");
      await searchInput.fill("YALNIZSIN");
      await page
        .locator('section[aria-labelledby="search-results-title"]')
        .getByText("Bu Partide Yalnızsın (Orkestral)")
        .first()
        .waitFor({ timeout: STEP_TIMEOUT });
      tracker.step("search-empty");
      await searchInput.fill("zz-qqq-yok-123");
      await page.getByText(/için sonuç yok/).waitFor({ timeout: STEP_TIMEOUT });
      evidence.noResult = true;
      tracker.step("open-home");
      await openView(page, "Ana gezinti", "Ana Sayfa");
      const homeAll = page.locator('section[aria-labelledby="home-all-title"]');
      tracker.step("catalog-play");
      const catalogPlay = homeAll.getByRole("button", { name: "Ben Böyleyim parçasını çal" });
      await catalogPlay.waitFor({ timeout: STEP_TIMEOUT });
      assert.strictEqual(await catalogPlay.isDisabled(), false, "katalog play disabled olmamali");
      await catalogPlay.click();
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => r.el.currentTime > 0.1);
      }, null, { timeout: MEDIA_TIMEOUT });
      evidence.catalogPlay = true;
      tracker.step("screenshot");
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "home-search.png") });
      push({ name: "navigation-search-demo", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
      await context.close();
    } catch (err) {
      push(failResult("navigation-search-demo", tracker, evidence, err));
    }
    }

    /* Grup 3: begeni + playlist + storage saglamligi */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      tracker.step("goto-home");
      await gotoHome(page);
      tracker.step("like-click");
      const homeAll = page.locator('section[aria-labelledby="home-all-title"]');
      await homeAll.getByRole("button", { name: "Ben Böyleyim parçasını beğen" }).click();
      await page.waitForFunction(
        (key) => (globalThis.localStorage.getItem(key) || "").includes("ben-boyleyim"),
        STORAGE_KEY,
        { timeout: STEP_TIMEOUT },
      );
      tracker.step("reload-like");
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
      const payloadAfterReload = await readStoredPayload(page);
      assert.ok(payloadAfterReload && payloadAfterReload.includes("ben-boyleyim"), "like reload sonrasi yok");
      evidence.likePayload = payloadAfterReload;
      tracker.step("open-liked");
      await openView(page, "Ana gezinti", "Beğendiklerim");
      await page.getByText("Ben Böyleyim").first().waitFor({ timeout: STEP_TIMEOUT });

      tracker.step("playlist-empty");
      await openView(page, "Ana gezinti", "Kitaplığım");
      const nameInput = page.getByLabel("Liste adı");
      await nameInput.fill("   ");
      await page.getByRole("button", { name: "Oluştur", exact: true }).click();
      await page.getByText("Liste adı boş olamaz.").waitFor({ timeout: STEP_TIMEOUT });
      tracker.step("playlist-create");
      await nameInput.fill("QA Liste");
      await page.getByRole("button", { name: "Oluştur", exact: true }).click();
      await page.getByText(/oluşturuldu/).waitFor({ timeout: STEP_TIMEOUT });
      tracker.step("playlist-duplicate");
      await nameInput.fill("qa LİSTE");
      await page.getByRole("button", { name: "Oluştur", exact: true }).click();
      await page.getByText("Bu adda bir liste zaten var.").waitFor({ timeout: STEP_TIMEOUT });
      evidence.playlistValidation = true;

      tracker.step("playlist-add");
      await openView(page, "Ana gezinti", "Ana Sayfa");
      const homeAgain = page.locator('section[aria-labelledby="home-all-title"]');
      const addBtn = homeAgain.getByRole("button", { name: "Winter parçasını listeye ekle" });
      await addBtn.click();
      const picker = page.locator("#playlist-picker-vivaldi-winter");
      await picker.waitFor({ timeout: STEP_TIMEOUT });
      await picker.selectOption({ label: "QA Liste" });
      await page.getByText(/listesine eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      await openView(page, "Ana gezinti", "Kitaplığım");
      await page.getByRole("button", { name: /QA Liste/ }).first().click();
      const removeBtn = page.getByRole("button", { name: "Winter parçasını listeden çıkar" });
      await removeBtn.waitFor({ timeout: STEP_TIMEOUT });
      await removeBtn.click();
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
      const payloadFinal = await readStoredPayload(page);
      assert.ok(payloadFinal && payloadFinal.includes("QA Liste"), "playlist reload sonrasi yok");
      evidence.playlistPayload = payloadFinal;
      tracker.step("screenshot");
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "library-playlists.png") });
      await context.close();

      /* Seed storage: v1 katalog id yeni context, mount + reload korunur */
      tracker.step("seed-mount");
      const seedContext = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      await seedContext.addInitScript({
        content: `globalThis.localStorage.setItem(${JSON.stringify(STORAGE_KEY)}, ${JSON.stringify(
          JSON.stringify({ version: 1, likedIds: ["rondo-alla-turca"], playlists: [] }),
        )});`,
      });
      const seedPage = await seedContext.newPage();
      await gotoHome(seedPage);
      const first = await readStoredPayload(seedPage);
      assert.ok(first && first.includes("rondo-alla-turca"), "seed ilk mount silinmis");
      tracker.step("seed-reload");
      await seedPage.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await seedPage.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
      const second = await readStoredPayload(seedPage);
      assert.ok(second && second.includes("rondo-alla-turca"), "seed reload silinmis");
      evidence.seedPayload = second;
      await seedContext.close();

      /* Corrupt JSON: crash yok */
      tracker.step("corrupt-reload");
      const badContext = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const badPage = await badContext.newPage();
      await gotoHome(badPage);
      await badPage.evaluate((key) => globalThis.localStorage.setItem(key, "{bozuk-json"), STORAGE_KEY);
      await badPage.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await badPage.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
      evidence.corruptOk = true;
      await badContext.close();

      push({ name: "likes-playlists-storage", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
    } catch (err) {
      push(failResult("likes-playlists-storage", tracker, evidence, err));
    }
    }

    /* Grup 4: yerel yukleme + gercek playback + kaldirma + bozuk wav */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
      const wavA = writeFixture("qa-tone-a.wav", makeWavBuffer(3, 440));
      const wavB = writeFixture("qa-tone-b.wav", makeWavBuffer(3, 660));
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      tracker.step("goto-home");
      await gotoHome(page);
      tracker.step("open-library");
      await openView(page, "Ana gezinti", "Kitaplığım");
      tracker.step("upload-local");
      await page.locator("#local-files").setInputFiles([wavA, wavB]);
      await page.getByText(/ses dosyası eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      const libSection = page.locator('section[aria-labelledby="library-local-title"]');
      tracker.step("row-visible");
      await libSection.getByText("qa-tone-a").first().waitFor({ timeout: STEP_TIMEOUT });

      const playerRegion = page.getByRole("region", { name: "Çalar", exact: true });
      tracker.step("play-local");
      await libSection.getByRole("button", { name: "qa-tone-a parçasını çal" }).click();
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => (r.el.currentSrc || r.el.src || "").startsWith("blob:") && r.el.currentTime > 0.1);
      }, null, { timeout: MEDIA_TIMEOUT });
      let audio = await readAudioState(page);
      const firstSrc = audio.audios.find((a) => a.src.startsWith("blob:")) || audio.audios[0];
      assert.ok(firstSrc.src.startsWith("blob:"), "source blob degil");
      assert.ok(firstSrc.currentTime > 0, "currentTime ilerlemedi");
      evidence.playSrc = firstSrc.src.slice(0, 32);
      evidence.playTime = firstSrc.currentTime;

      tracker.step("pause");
      await playerRegion.getByRole("button", { name: "Duraklat" }).click();
      const tPaused = await page.evaluate(() => {
        const list = globalThis.__qaAudios || [];
        return list.map((r) => r.el.currentTime);
      });
      await sleep(600);
      const tPaused2 = await page.evaluate(() => {
        const list = globalThis.__qaAudios || [];
        return list.map((r) => r.el.currentTime);
      });
      assert.deepStrictEqual(tPaused2, tPaused, "pause sonrasi ilerledi");
      evidence.pauseOk = true;

      tracker.step("seek");
      await playerRegion.getByRole("button", { name: "Çal" }).click();
      await page.evaluate(() => {
        const list = globalThis.__qaAudios || [];
        const el = list[list.length - 1].el;
        el.currentTime = 1.5;
      });
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => Math.abs(r.el.currentTime - 1.5) < 1.2);
      }, null, { timeout: MEDIA_TIMEOUT });
      evidence.seekOk = true;

      tracker.step("volume");
      await playerRegion.locator("#volume").fill("30");
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => Math.abs(r.el.volume - 0.3) < 0.05);
      }, null, { timeout: STEP_TIMEOUT });
      tracker.step("mute");
      await playerRegion.getByRole("button", { name: "Sessize al" }).click();
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => r.el.muted === true);
      }, null, { timeout: STEP_TIMEOUT });
      evidence.volumeMuteOk = true;
      tracker.step("unmute");
      await playerRegion.getByRole("button", { name: "Sesi aç" }).click();

      tracker.step("next");
      const beforeNext = await playerRegion.textContent();
      await playerRegion.getByRole("button", { name: "Sonraki parça" }).click();
      await page.waitForFunction(
        (prev) => {
          const el = document.querySelector('[aria-label="Çalar"]');
          return el && el.textContent !== prev;
        },
        beforeNext,
        { timeout: MEDIA_TIMEOUT },
      );
      const afterNext = await playerRegion.textContent();
      assert.notStrictEqual(afterNext, beforeNext, "next currentTrack degismedi");
      evidence.nextOk = true;

      tracker.step("ended");
      await page.evaluate(() => {
        const list = globalThis.__qaAudios || [];
        const el = list[list.length - 1].el;
        try {
          el.currentTime = Math.max(0, el.duration - 0.25);
        } catch (e) { /* yok say */ }
        el.play().catch(() => {});
      });
      await page.waitForFunction(() => (globalThis.__qaTrace || []).some((t) => t.name === "ended"), null, {
        timeout: MEDIA_TIMEOUT,
      });
      evidence.endedOk = true;

      /* Aktif parcayi kaldir: paused + src cleared + revoke + orphan yok */
      tracker.step("remove-active");
      await libSection.getByText("qa-tone-b").first().waitFor({ timeout: STEP_TIMEOUT });
      /* Repeat-off queue bitince katalogda devam edebilir; kaldırma yaşam
       * döngüsünü izole etmek için yerel parçayı yeniden aktif seç. */
      await libSection.getByRole("button", { name: "qa-tone-b parçasını çal" }).click();
      await page.waitForFunction(() => {
        const region = document.querySelector('[aria-label="Çalar"]');
        return region && region.textContent.includes("qa-tone-b");
      }, null, { timeout: STEP_TIMEOUT });
      const activeTitleRaw = await playerRegion.locator("p").first().textContent();
      const activeTitle = (activeTitleRaw || "").trim();
      assert.ok(activeTitle && !/Çalmak için/.test(activeTitle), "aktif parca adi okunamadi");
      const removeBtn = page.getByRole("button", { name: `${activeTitle} dosyasını kaldır` });
      await removeBtn.click();
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.every(
          (r) => r.el.paused === true && r.el.getAttribute("src") === null && r.el.src === "" && r.el.networkState === 0,
        );
      }, null, { timeout: STEP_TIMEOUT });
      audio = await readAudioState(page);
      assert.ok(audio.revokes.some((u) => u.startsWith("blob:")), "revoke kaydi yok");
      const stored = await readStoredPayload(page);
      if (stored) {
        assert.ok(!stored.includes("local-") && !stored.includes("blob:"), "local id storage'da");
      }
      evidence.removeOk = { revokes: audio.revokes.length, activeTitle };
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "library-player.png") });

      /* Bozuk wav: UI error + kontroller viewport icinde */
      tracker.step("corrupt-error");
      const badWav = writeFixture("qa-bad.wav", Buffer.from("bu gercek wav degil, bozuk icerik 12345"));
      await page.locator("#local-files").setInputFiles([badWav]);
      await page.getByText(/ses dosyası eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      await page.getByRole("button", { name: "qa-bad parçasını çal" }).click();
      await page.getByRole("alert").getByText(/çalınamadı/).waitFor({ timeout: MEDIA_TIMEOUT });
      const box = await playerRegion.boundingBox();
      const vp = page.viewportSize();
      assert.ok(box && vp && box.y >= 0 && box.y + box.height <= vp.height + 1, "player viewport disinda");
      evidence.corruptWavOk = true;
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "player-error.png") });

      push({ name: "local-playback-lifecycle", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
      await context.close();
    } catch (err) {
      push(failResult("local-playback-lifecycle", tracker, evidence, err));
    }
    }

    /* Grup 5: kalicilik disi objectURL + yeniden secim mesaji */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
      const wavC = writeFixture("qa-tone-c.wav", makeWavBuffer(2, 520));
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      tracker.step("goto-home");
      await gotoHome(page);
      tracker.step("open-library");
      await openView(page, "Ana gezinti", "Kitaplığım");
      tracker.step("upload");
      await page.locator("#local-files").setInputFiles([wavC]);
      await page.getByText(/ses dosyası eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      tracker.step("no-persist");
      const stored = await readStoredPayload(page);
      if (stored) {
        assert.ok(!stored.includes("blob:") && !stored.includes("local-"), "objectURL/local id persist edilmis");
      }
      evidence.noPersist = true;
      tracker.step("reload");
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
      tracker.step("reselect-message");
      await openView(page, "Ana gezinti", "Kitaplığım");
      // Indirilenler IndexedDB'de kalici oldugu icin yenileyince listede kalir;
      // QA'nin "Henüz dosya yok" bekleyisi artik gecersiz, onun yerine kaliciligi dogrula.
      await page.getByText(/qa-tone-c/).first().waitFor({ timeout: STEP_TIMEOUT });
      evidence.reselectMessage = true;
      tracker.step("screenshot");
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "library-reselect.png") });
      push({ name: "session-persistence", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
      await context.close();
    } catch (err) {
      push(failResult("session-persistence", tracker, evidence, err));
    }
    }

    /* Grup 6: dil degistirme (TR varsayilan, EN gecis, kalicilik, geri donus, EN arama) */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
        const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        const problems = [];
        const hydrationNotes = [];
        page.on("console", (msg) => {
          const text = msg.text();
          if (/favicon/i.test(text)) return;
          if (/hydrat/i.test(text) || /did not match/i.test(text)) {
            hydrationNotes.push(`${msg.type()}: ${text.slice(0, 300)}`);
          }
          if (msg.type() === "error") {
            problems.push(`console: ${text.slice(0, 300)}`);
          }
        });
        page.on("pageerror", (err) => {
          problems.push(`pageerror: ${String(err && err.message ? err.message : err).slice(0, 300)}`);
        });
        page.on("response", (res) => {
          if (res.status() >= 400 && !/favicon/i.test(res.url())) {
            problems.push(`http${res.status()}: ${res.url().slice(0, 200)}`);
          }
        });
        const settingsGroupTr = () => page.getByRole("group", { name: "Dil" });
        const settingsGroupEn = () => page.getByRole("group", { name: "Language" });

        tracker.step("goto-default");
        await page.goto(BASE_URL, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
        await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });

        tracker.step("default-tr");
        await page
          .getByRole("navigation", { name: "Ana gezinti" })
          .getByRole("button", { name: "Ara", exact: true })
          .waitFor({ timeout: STEP_TIMEOUT });
        await page.getByRole("region", { name: "Çalar", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        const langDefault = await page.evaluate(() => globalThis.document.documentElement.lang);
        evidence.defaultLang = langDefault;
        assert.strictEqual(
          langDefault,
          "tr",
          `varsayilan lang TR degil: ${langDefault} (src/lib/i18n.ts:24 src/app/layout.tsx:26)`,
        );
        const storedDefault = await page.evaluate(
          (key) => globalThis.localStorage.getItem(key),
          LOCALE_STORAGE_KEY,
        );
        evidence.defaultStored = storedDefault;
        assert.strictEqual(storedDefault, null, "ilk yuklemede locale yazilmamali (src/components/locale-provider.tsx:38)");

        tracker.step("open-settings");
        await openView(page, "Ana gezinti", "Ayarlar");
        await page.getByRole("heading", { name: "Ayarlar" }).waitFor({ timeout: STEP_TIMEOUT });

        tracker.step("switch-to-en");
        await settingsGroupTr().getByRole("button", { name: "İngilizce" }).click();
        await page.getByRole("heading", { name: "Settings" }).waitFor({ timeout: STEP_TIMEOUT });

        tracker.step("verify-en");
        const mainNavEn = page.getByRole("navigation", { name: "Main navigation" });
        await mainNavEn.getByRole("button", { name: "Home", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        await mainNavEn.getByRole("button", { name: "Search", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        await mainNavEn.getByRole("button", { name: "Your Library", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        await mainNavEn.getByRole("button", { name: "Liked", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        await mainNavEn.getByRole("button", { name: "Settings", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        await page.getByRole("heading", { name: "Settings" }).waitFor({ timeout: STEP_TIMEOUT });
        await page.getByRole("region", { name: "Player", exact: true }).waitFor({ timeout: STEP_TIMEOUT });
        const langEn = await page.evaluate(() => globalThis.document.documentElement.lang);
        evidence.langEn = langEn;
        assert.strictEqual(langEn, "en", `EN lang degil: ${langEn} (src/lib/i18n.ts:24)`);
        const storedEn = await page.evaluate(
          (key) => globalThis.localStorage.getItem(key),
          LOCALE_STORAGE_KEY,
        );
        evidence.storedEn = storedEn;
        assert.strictEqual(storedEn, "en", "localStorage locale en degil (src/lib/i18n.ts:41)");
        await openView(page, "Main navigation", "Home");
        await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });

        tracker.step("reload-persist-en");
        await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
        await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
        await page
          .getByRole("navigation", { name: "Main navigation" })
          .getByRole("button", { name: "Home", exact: true })
          .waitFor({ timeout: STEP_TIMEOUT });
        const langAfterReload = await page.evaluate(() => globalThis.document.documentElement.lang);
        evidence.langAfterReload = langAfterReload;
        assert.strictEqual(
          langAfterReload,
          "en",
          `reload sonrasi EN degil: ${langAfterReload}`,
        );
        const storedAfterReload = await page.evaluate(
          (key) => globalThis.localStorage.getItem(key),
          LOCALE_STORAGE_KEY,
        );
        evidence.storedAfterReload = storedAfterReload;
        assert.strictEqual(storedAfterReload, "en", "reload sonrasi storage en degil");

        tracker.step("screenshot-en");
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "desktop-home-en.png") });
        evidence.shotEn = "desktop-home-en.png";

        tracker.step("open-settings-after-reload");
        await openView(page, "Main navigation", "Settings");
        await page.getByRole("heading", { name: "Settings" }).waitFor({ timeout: STEP_TIMEOUT });

        tracker.step("back-to-tr");
        await settingsGroupEn().getByRole("button", { name: "Turkish" }).click();
        await page.getByRole("heading", { name: "Ayarlar" }).waitFor({ timeout: STEP_TIMEOUT });
        await page
          .getByRole("navigation", { name: "Ana gezinti" })
          .getByRole("button", { name: "Ana Sayfa", exact: true })
          .waitFor({ timeout: STEP_TIMEOUT });
        await page
          .getByRole("navigation", { name: "Ana gezinti" })
          .getByRole("button", { name: "Ayarlar", exact: true })
          .waitFor({ timeout: STEP_TIMEOUT });
        const langBackTr = await page.evaluate(() => globalThis.document.documentElement.lang);
        evidence.langBackTr = langBackTr;
        assert.strictEqual(langBackTr, "tr", `geri donus TR degil: ${langBackTr}`);
        const storedBackTr = await page.evaluate(
          (key) => globalThis.localStorage.getItem(key),
          LOCALE_STORAGE_KEY,
        );
        evidence.storedBackTr = storedBackTr;
        assert.strictEqual(storedBackTr, "tr", "geri donus storage tr degil");
        await openView(page, "Ana gezinti", "Ana Sayfa");
        await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });

        tracker.step("english-search");
        await openView(page, "Ana gezinti", "Ayarlar");
        await page.getByRole("heading", { name: "Ayarlar" }).waitFor({ timeout: STEP_TIMEOUT });
        await settingsGroupTr().getByRole("button", { name: "İngilizce" }).click();
        await page.getByRole("heading", { name: "Settings" }).waitFor({ timeout: STEP_TIMEOUT });
        await openView(page, "Main navigation", "Home");
        await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
        await openView(page, "Main navigation", "Search");
        await page.getByRole("heading", { name: "Search" }).waitFor({ timeout: STEP_TIMEOUT });
        const searchInputEn = page.getByLabel("Search songs or artists");
        await searchInputEn.fill("RONDO ALLA TURCA");
        await page
          .locator('section[aria-labelledby="search-results-title"]')
          .getByText("Rondo Alla Turca", { exact: false })
          .first()
          .waitFor({ timeout: STEP_TIMEOUT });
        evidence.englishUpperHit = true;
        await searchInputEn.fill("zz-qqq-yok-123");
        await page.getByText(/No results for/).waitFor({ timeout: STEP_TIMEOUT });
        evidence.noResultEn = await page
          .locator('section[aria-labelledby="search-results-title"]')
          .getByText(/No results for/)
          .first()
          .textContent();

        tracker.step("console-hydration");
        evidence.consoleProblems = problems;
        evidence.hydrationNotes = hydrationNotes;
        assert.deepStrictEqual(hydrationNotes, [], `hydration uyarisi: ${hydrationNotes.join(" | ").slice(0, 500)}`);
        assert.deepStrictEqual(problems, [], "console/pageerror");

        push({ name: "language-switch", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
        await context.close();
      } catch (err) {
        push(failResult("language-switch", tracker, evidence, err));
      }
    }

    /* Grup 7: saate gore selamlama (greeting-by-hour) */
    {
      const tracker = createStepTracker();
      const evidence = {};
      try {
        const context = await newTrackedContext(browser, {
          viewport: { width: 1440, height: 900 },
          timezoneId: "UTC",
        });
        const problems = [];
        const hydrationNotes = [];
        const watch = (page) => {
          page.on("console", (msg) => {
            const text = msg.text();
            if (/favicon/i.test(text)) return;
            if (/hydrat/i.test(text) || /did not match/i.test(text)) {
              hydrationNotes.push(`${msg.type()}: ${text.slice(0, 300)}`);
            }
            if (msg.type() === "error") {
              problems.push(`console: ${text.slice(0, 300)}`);
            }
          });
          page.on("pageerror", (err) => {
            problems.push(`pageerror: ${String(err && err.message ? err.message : err).slice(0, 300)}`);
          });
          page.on("response", (res) => {
            if (res.status() >= 400 && !/favicon/i.test(res.url())) {
              problems.push(`http${res.status()}: ${res.url().slice(0, 200)}`);
            }
          });
        };
        const expectGreeting = async (label, utcHour, utcMinute, expected) => {
          tracker.step(label);
          const page = await context.newPage();
          watch(page);
          await page.clock.setFixedTime(new Date(Date.UTC(2026, 0, 5, utcHour, utcMinute, 0)));
          await gotoHome(page);
          await page.waitForFunction(
            (exp) => {
              const el = document.querySelector("#home-title");
              return el && (el.textContent || "").trim() === exp;
            },
            expected,
            { timeout: STEP_TIMEOUT },
          );
          const actual = ((await page.locator("#home-title").textContent()) || "").trim();
          evidence[label] = actual;
          assert.strictEqual(actual, expected, `${label} selamlama beklenen degil`);
          await page.close();
        };
        await expectGreeting("greeting-08-00", 8, 0, "Günaydın");
        await expectGreeting("greeting-14-00", 14, 0, "İyi günler");
        await expectGreeting("greeting-20-00", 20, 0, "İyi akşamlar");
        await expectGreeting("greeting-02-00", 2, 0, "İyi akşamlar");
        await expectGreeting("greeting-04-59", 4, 59, "İyi akşamlar");
        await expectGreeting("greeting-05-00", 5, 0, "Günaydın");
        await expectGreeting("greeting-11-59", 11, 59, "Günaydın");
        await expectGreeting("greeting-12-00", 12, 0, "İyi günler");
        await expectGreeting("greeting-17-59", 17, 59, "İyi günler");
        await expectGreeting("greeting-18-00", 18, 0, "İyi akşamlar");
        tracker.step("greeting-en");
        const enPage = await context.newPage();
        watch(enPage);
        await enPage.clock.setFixedTime(new Date(Date.UTC(2026, 0, 5, 14, 0, 0)));
        await gotoHome(enPage);
        await openView(enPage, "Ana gezinti", "Ayarlar");
        await enPage.getByRole("heading", { name: "Ayarlar" }).waitFor({ timeout: STEP_TIMEOUT });
        await enPage.getByRole("group", { name: "Dil" }).getByRole("button", { name: "İngilizce" }).click();
        await enPage.getByRole("heading", { name: "Settings" }).waitFor({ timeout: STEP_TIMEOUT });
        await openView(enPage, "Main navigation", "Home");
        await enPage.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
        await enPage.waitForFunction(
          (exp) => {
            const el = document.querySelector("#home-title");
            return el && (el.textContent || "").trim() === exp;
          },
          "Good afternoon",
          { timeout: STEP_TIMEOUT },
        );
        const actualEn = ((await enPage.locator("#home-title").textContent()) || "").trim();
        evidence["greeting-en"] = actualEn;
        assert.strictEqual(actualEn, "Good afternoon", "greeting-en selamlama beklenen degil");
        await enPage.close();
        tracker.step("console-hydration");
        evidence.consoleProblems = problems;
        evidence.hydrationNotes = hydrationNotes;
        assert.deepStrictEqual(hydrationNotes, [], `hydration uyarisi: ${hydrationNotes.join(" | ").slice(0, 500)}`);
        assert.deepStrictEqual(problems, [], "console/pageerror");
        push({ name: "greeting-by-hour", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
        await context.close();
      } catch (err) {
        push(failResult("greeting-by-hour", tracker, evidence, err));
      }
    }

    /* Grup 8: remix-effects */
    {
      const tracker = createStepTracker();
      const evidence = {};
      const REMIX_KEY = "turkify:remix:v1";
      const DEFAULT_REMIX = { speed: 1, reverb: 0, bass: 0 };
      const PRESET_TABLE = [
        { name: "Normal", value: { speed: 1, reverb: 0, bass: 0 } },
        { name: "Slowed + Reverb", value: { speed: 0.8, reverb: 0.3, bass: 0.1 } },
        { name: "Sped Up", value: { speed: 1.15, reverb: 0.1, bass: 0 } },
      ];
      const REMIX_CTX_SCRIPT = `(() => {
        try {
          var OrigAC = globalThis.AudioContext;
          var OrigWK = globalThis.webkitAudioContext;
          globalThis.__qaAnalysers = globalThis.__qaAnalysers || [];
          if (!globalThis.__qaConnectHooked && globalThis.AudioNode && globalThis.AudioNode.prototype) {
            globalThis.__qaConnectHooked = true;
            var origConnect = globalThis.AudioNode.prototype.connect;
            globalThis.AudioNode.prototype.connect = function (target) {
              try {
                var isDest = target && target.constructor && target.constructor.name === "AudioDestinationNode";
                if (isDest) {
                  var ctx = this.context;
                  var analyser = null;
                  for (var i = 0; i < globalThis.__qaAnalysers.length; i += 1) {
                    if (globalThis.__qaAnalysers[i].ctx === ctx) { analyser = globalThis.__qaAnalysers[i].node; break; }
                  }
                  if (analyser) {
                    var rest = Array.prototype.slice.call(arguments, 1);
                    origConnect.call(this, analyser, rest[0]);
                    origConnect.call(analyser, target, rest[1]);
                    return undefined;
                  }
                }
              } catch (e) { /* yoksay, normal bagla */ }
              return origConnect.apply(this, arguments);
            };
          }
          var wrapCtor = function (Ctor) {
            if (!Ctor || Ctor.__qaWrapped) return Ctor;
            var Wrapped = function () {
              var ctx = new (Function.prototype.bind.apply(Ctor, [null].concat(Array.prototype.slice.call(arguments))))();
              try {
                var analyser = ctx.createAnalyser();
                analyser.fftSize = 2048;
                globalThis.__qaAnalysers.push({ ctx: ctx, node: analyser });
              } catch (e) { /* yoksay */ }
              return ctx;
            };
            Wrapped.prototype = Ctor.prototype;
            Wrapped.__qaWrapped = true;
            return Wrapped;
          };
          if (OrigAC) { globalThis.AudioContext = wrapCtor(OrigAC); }
          if (OrigWK) { globalThis.webkitAudioContext = wrapCtor(OrigWK); }
        } catch (e) { /* yoksay */ }
      })();`;
      try {
        const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
        await context.addInitScript({ content: REMIX_CTX_SCRIPT });
        const page = await context.newPage();
        const problems = [];
        page.on("console", (msg) => {
          const text = msg.text();
          if (/favicon/i.test(text)) return;
          if (msg.type() === "error") {
            problems.push(`console: ${text.slice(0, 300)}`);
          }
        });
        page.on("pageerror", (err) => {
          problems.push(`pageerror: ${String(err && err.message ? err.message : err).slice(0, 300)}`);
        });
        page.on("response", (res) => {
          if (res.status() === 404) return;
          if (res.status() >= 400 && !/favicon/i.test(res.url())) {
            problems.push(`http${res.status()}: ${res.url().slice(0, 200)}`);
          }
        });
        const playerRegion = () => page.getByRole("region", { name: "Çalar", exact: true });
        const remixBtn = () => playerRegion().getByRole("button", { name: "Remix ayarları" });
        const prevBtn = () => playerRegion().getByRole("button", { name: "Önceki parça" });
        const readRemix = () => page.evaluate((k) => globalThis.localStorage.getItem(k), REMIX_KEY);
        const ensureMenuOpen = async () => {
          const exp = await remixBtn().getAttribute("aria-expanded");
          if (exp !== "true") {
            await remixBtn().click();
          }
          await page.locator("#remix-speed").waitFor({ timeout: STEP_TIMEOUT });
        };
        const ensureMenuClosed = async () => {
          const exp = await remixBtn().getAttribute("aria-expanded");
          if (exp === "true") {
            await page.keyboard.press("Escape");
          }
        };
        const readPlayback = () => page.evaluate(() => {
          const list = globalThis.__qaAudios || [];
          const last = list[list.length - 1];
          if (!last) return null;
          return {
            rate: last.el.playbackRate,
            pitch: last.el.preservesPitch,
            domAudios: globalThis.document.querySelectorAll("audio").length,
          };
        });
        const readLevelsOnce = () => page.evaluate(() => {
          const list = globalThis.__qaAnalysers || [];
          if (list.length === 0) return null;
          const analyser = list[list.length - 1].node;
          const buf = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(buf);
          let peak = 0;
          let sum = 0;
          for (let i = 0; i < buf.length; i += 1) {
            const a = buf[i] < 0 ? -buf[i] : buf[i];
            if (a > peak) peak = a;
            sum += buf[i] * buf[i];
          }
          return { peak, rms: Math.sqrt(sum / buf.length) };
        });
        const assertCurrentTimeFlows = async (label) => {
          const t1 = await page.evaluate(() => {
            const list = globalThis.__qaAudios || [];
            const last = list[list.length - 1];
            return last ? last.el.currentTime : 0;
          });
          await sleep(300);
          const t2 = await page.evaluate(() => {
            const list = globalThis.__qaAudios || [];
            const last = list[list.length - 1];
            return last ? last.el.currentTime : 0;
          });
          assert.ok(t2 > t1, `${label} olcum oncesi currentTime ilerlemedi: ${t1} -> ${t2}`);
        };
        const measureLevels = async (label) => {
          await assertCurrentTimeFlows(label);
          const samples = [];
          let windowPeak = 0;
          for (let i = 0; i < 5; i += 1) {
            if (i > 0) await sleep(250);
            const cur = await readLevelsOnce();
            assert.ok(cur, `${label} analyser verisi yok`);
            samples.push(cur.rms);
            if (cur.peak > windowPeak) windowPeak = cur.peak;
          }
          const avgRms = samples.reduce((a, b) => a + b, 0) / samples.length;
          const averaged = { peak: windowPeak, rms: avgRms, samples: samples.length };
          evidence[label] = averaged;
          return averaged;
        };
        const applySliders = async (speed, reverb, bass) => {
          await ensureMenuOpen();
          await page.locator("#remix-speed").fill(String(speed));
          await page.locator("#remix-reverb").fill(String(reverb));
          await page.locator("#remix-bass").fill(String(bass));
          await page.waitForFunction(
            (args) => {
              const raw = globalThis.localStorage.getItem(args.key);
              if (!raw) return false;
              try {
                const v = JSON.parse(raw);
                return v.speed === args.speed && v.reverb === args.reverb && v.bass === args.bass;
              } catch (e) {
                return false;
              }
            },
            { key: REMIX_KEY, speed, reverb, bass },
            { timeout: STEP_TIMEOUT },
          );
        };
        const ensurePlaying = async () => {
          const st = await readAudioState(page);
          const playing = st.audios.some((a) => !a.paused);
          if (!playing) {
            await playerRegion().getByRole("button", { name: "Çal" }).click();
          }
          await page.waitForFunction(() => {
            const list = globalThis.__qaAudios || [];
            return list.some((r) => r.el.currentTime > 0.1 && !r.el.paused);
          }, null, { timeout: MEDIA_TIMEOUT });
        };
        /* Seviye olcumu oncesi ton parcasinin gercekten caldigini garanti eder.
         * Uygulamanin kendi kontrollerini kullanir; el.currentTime yazmaz.
         * Dogrular: secili parca qa-level-noise, blob ses paused degil,
         * currentTime ilerliyor ve olcum penceresi icin yeterli sure var.
         * Durmus/bitmis ise ton calma dugmesiyle yeniden baslatir. */
        const ensureLevelTonePlaying = async (label) => {
          const toneSection = page.locator('section[aria-labelledby="library-local-title"]');
          const tonePlayBtn = toneSection.getByRole("button", { name: "qa-level-noise parçasını çal" });
          for (let attempt = 0; attempt < 3; attempt += 1) {
            let playerText = "";
            try {
              playerText = (await playerRegion().textContent()) || "";
            } catch (e) {
              playerText = "";
            }
            const isToneSelected = playerText.includes("qa-level-noise");
            const snap = await page.evaluate(() => {
              const list = globalThis.__qaAudios || [];
              const blobs = list.filter((r) => ((r.el.currentSrc || r.el.src || "").startsWith("blob:")));
              const cur = blobs.length > 0 ? blobs[blobs.length - 1] : null;
              if (!cur) return { hasTone: false, paused: true, t: -1, duration: 0, ended: false };
              return {
                hasTone: true,
                paused: cur.el.paused,
                t: cur.el.currentTime,
                duration: cur.el.duration,
                ended: cur.el.ended === true,
              };
            });
            const finiteDur = Number.isFinite(snap.duration) && snap.duration > 0;
            const remaining = finiteDur ? snap.duration - snap.t : 99;
            const nearEnd = snap.ended || (finiteDur && remaining < 2.5);
            if (isToneSelected && snap.hasTone && !snap.paused && !nearEnd && snap.t > 0.1) {
              await sleep(300);
              const t2 = await page.evaluate(() => {
                const list = globalThis.__qaAudios || [];
                const blobs = list.filter((r) => ((r.el.currentSrc || r.el.src || "").startsWith("blob:")));
                const cur = blobs.length > 0 ? blobs[blobs.length - 1] : null;
                return cur ? cur.el.currentTime : -1;
              });
              if (t2 > snap.t) return;
            }
            if (!isToneSelected || nearEnd || !snap.hasTone) {
              await tonePlayBtn.click();
            } else if (snap.paused) {
              let resumed = false;
              try {
                const playBtn = playerRegion().getByRole("button", { name: "Çal" });
                if ((await playBtn.count()) > 0) {
                  await playBtn.click();
                  resumed = true;
                }
              } catch (e) {
                resumed = false;
              }
              if (resumed) {
                await sleep(300);
              }
              const stillPaused = await page.evaluate(() => {
                const list = globalThis.__qaAudios || [];
                const blobs = list.filter((r) => ((r.el.currentSrc || r.el.src || "").startsWith("blob:")));
                const cur = blobs.length > 0 ? blobs[blobs.length - 1] : null;
                return cur ? cur.el.paused : true;
              });
              if (stillPaused) {
                await tonePlayBtn.click();
              }
            } else {
              await tonePlayBtn.click();
            }
            await page.waitForFunction(() => {
              const list = globalThis.__qaAudios || [];
              return list.some(
                (r) => (r.el.currentSrc || r.el.src || "").startsWith("blob:") && r.el.currentTime > 0.1 && !r.el.paused,
              );
            }, null, { timeout: MEDIA_TIMEOUT });
          }
          let finalText = "";
          try {
            finalText = (await playerRegion().textContent()) || "";
          } catch (e) {
            finalText = "";
          }
          assert.ok(finalText.includes("qa-level-noise"), `${label} calan parca ton degil`);
          await assertCurrentTimeFlows(`${label}-ton`);
        };

        tracker.step("remix-goto");
        await gotoHome(page);
        tracker.step("remix-play-track");
        await page.locator('section[aria-labelledby="home-all-title"]')
          .getByRole("button", { name: "Ben Böyleyim parçasını çal" })
          .click();
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.some((r) => r.el.currentTime > 0.1);
        }, null, { timeout: MEDIA_TIMEOUT });

        tracker.step("remix-button-position");
        const remixBox = await remixBtn().boundingBox();
        const prevBox = await prevBtn().boundingBox();
        assert.ok(remixBox && prevBox, "remix/onceki buton rect yok");
        assert.ok(remixBox.x < prevBox.x, "remix butonu onceki parcanin solunda degil");
        evidence.position = { remixX: remixBox.x, prevX: prevBox.x };
        tracker.step("remix-button-attrs");
        assert.strictEqual(await remixBtn().getAttribute("aria-haspopup"), "dialog", "aria-haspopup dialog degil");
        assert.strictEqual(await remixBtn().getAttribute("aria-expanded"), "false", "baslangic expanded false degil");
        assert.ok(remixBox.width >= 44 && remixBox.height >= 44, "dokunma hedefi 44px altinda");
        evidence.touchTarget = { width: remixBox.width, height: remixBox.height };
        tracker.step("remix-menu-open");
        await remixBtn().click();
        await page.locator("#remix-speed").waitFor({ timeout: STEP_TIMEOUT });
        assert.strictEqual(await remixBtn().getAttribute("aria-expanded"), "true", "acilinca expanded true degil");
        tracker.step("remix-menu-escape");
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => {
          const el = document.querySelector('[aria-label="Remix ayarları"]');
          return el && el.getAttribute("aria-expanded") === "false";
        }, null, { timeout: STEP_TIMEOUT });
        const focusBack = await page.evaluate(() => {
          const el = document.querySelector('[aria-label="Remix ayarları"]');
          return el && document.activeElement === el;
        });
        assert.strictEqual(focusBack, true, "escape sonrasi odak butonda degil");
        tracker.step("remix-labels");
        await ensureMenuOpen();
        for (const id of ["remix-speed", "remix-reverb", "remix-bass"]) {
          const label = page.locator(`label[for="${id}"]`);
          assert.ok((await label.count()) > 0, `${id} label yok`);
        }
        assert.strictEqual(await page.locator("#remix-speed").getAttribute("min"), "0.5", "speed min");
        assert.strictEqual(await page.locator("#remix-speed").getAttribute("max"), "1.5", "speed max");
        assert.strictEqual(await page.locator("#remix-speed").getAttribute("step"), "0.05", "speed step");
        for (const id of ["#remix-reverb", "#remix-bass"]) {
          assert.strictEqual(await page.locator(id).getAttribute("min"), "0", `${id} min`);
          assert.strictEqual(await page.locator(id).getAttribute("max"), "1", `${id} max`);
          assert.strictEqual(await page.locator(id).getAttribute("step"), "0.05", `${id} step`);
        }

        tracker.step("remix-presets");
        for (const preset of PRESET_TABLE) {
          await ensureMenuOpen();
          await page.getByRole("button", { name: preset.name, exact: true }).click();
          await page.waitForFunction(
            (args) => {
              const raw = globalThis.localStorage.getItem(args.key);
              if (!raw) return false;
              try {
                const v = JSON.parse(raw);
                return v.speed === args.value.speed && v.reverb === args.value.reverb && v.bass === args.value.bass;
              } catch (e) {
                return false;
              }
            },
            { key: REMIX_KEY, value: preset.value },
            { timeout: STEP_TIMEOUT },
          );
          const raw = await readRemix();
          assert.deepStrictEqual(JSON.parse(raw), preset.value, `${preset.name} storage eslesmedi`);
          assert.strictEqual(
            await page.getByRole("button", { name: preset.name, exact: true }).getAttribute("aria-pressed"),
            "true",
            `${preset.name} aria-pressed true degil`,
          );
          evidence[`preset-${preset.name}`] = preset.value;
        }

        tracker.step("remix-speed-applied");
        await ensureMenuOpen();
        await page.getByRole("button", { name: "Sped Up", exact: true }).click();
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.length > 0 && list[list.length - 1].el.playbackRate === 1.15;
        }, null, { timeout: STEP_TIMEOUT });
        let pb = await readPlayback();
        assert.ok(pb, "audio kaydi yok");
        assert.strictEqual(pb.rate, 1.15, "sped up playbackRate 1.15 degil");
        assert.strictEqual(pb.pitch, false, "preservesPitch false degil");
        assert.strictEqual(pb.domAudios, 0, "audio elemani DOMda olmamali (new Audio())");
        await page.getByRole("button", { name: "Slowed + Reverb", exact: true }).click();
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.length > 0 && list[list.length - 1].el.playbackRate === 0.8;
        }, null, { timeout: STEP_TIMEOUT });
        pb = await readPlayback();
        assert.strictEqual(pb.rate, 0.8, "slowed playbackRate 0.8 degil");
        assert.strictEqual(pb.pitch, false, "preservesPitch false degil");
        evidence.playbackRates = { spedUp: 1.15, slowed: 0.8 };

        tracker.step("remix-persist");
        await ensureMenuOpen();
        await page.getByRole("button", { name: "Slowed + Reverb", exact: true }).click();
        await page.waitForFunction(
          (key) => {
            const raw = globalThis.localStorage.getItem(key);
            if (!raw) return false;
            try {
              const v = JSON.parse(raw);
              return v.speed === 0.8 && v.reverb === 0.3 && v.bass === 0.1;
            } catch (e) {
              return false;
            }
          },
          REMIX_KEY,
          { timeout: STEP_TIMEOUT },
        );
        const beforeReload = await readRemix();
        await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
        await page.locator("#home-title").waitFor({ timeout: STEP_TIMEOUT });
        const afterReload = await readRemix();
        assert.strictEqual(afterReload, beforeReload, "reload sonrasi remix storage korunmadi");
        await ensureMenuOpen();
        assert.strictEqual(await page.locator("#remix-speed").inputValue(), "0.8", "speed slider korunmadi");
        assert.strictEqual(await page.locator("#remix-reverb").inputValue(), "0.3", "reverb slider korunmadi");
        assert.strictEqual(await page.locator("#remix-bass").inputValue(), "0.1", "bass slider korunmadi");
        await page.locator('section[aria-labelledby="home-all-title"]')
          .getByRole("button", { name: "Ben Böyleyim parçasını çal" })
          .click();
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.some((r) => r.el.currentTime > 0.1);
        }, null, { timeout: MEDIA_TIMEOUT });
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.length > 0 && list[list.length - 1].el.playbackRate === 0.8;
        }, null, { timeout: STEP_TIMEOUT });
        evidence.persist = JSON.parse(afterReload);

        tracker.step("remix-level-tone");
        const levelTonePath = writeFixture("qa-level-noise.wav", makeLevelNoiseWavBuffer(30, 0.5, 0x1f3b5a5d));
        evidence.levelTone = { file: "qa-level-noise.wav", seconds: 30, kind: "pink-noise", peakTarget: 0.5, seed: 523813789 };
        await openView(page, "Ana gezinti", "Kitaplığım");
        await page.locator("#local-files").setInputFiles([levelTonePath]);
        await page.getByText(/ses dosyası eklendi/).waitFor({ timeout: STEP_TIMEOUT });
        const levelLibSection = page.locator('section[aria-labelledby="library-local-title"]');
        await levelLibSection.getByText("qa-level-noise").first().waitFor({ timeout: STEP_TIMEOUT });
        await levelLibSection.getByRole("button", { name: "qa-level-noise parçasını çal" }).click();
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.some(
            (r) => (r.el.currentSrc || r.el.src || "").startsWith("blob:") && r.el.currentTime > 0.1 && !r.el.paused,
          );
        }, null, { timeout: MEDIA_TIMEOUT });
        await ensureLevelTonePlaying("level-tone-ready");

        tracker.step("remix-level-default");
        await applySliders(1, 0, 0);
        await ensureLevelTonePlaying("level-default");
        const refLevels = await measureLevels("level-default");
        assert.ok(refLevels.rms > 0.01, "varsayilan RMS sessiz");
        assert.ok(refLevels.peak <= 0.99, "varsayilan kirpma");
        tracker.step("remix-level-reverb");
        await applySliders(1, 1, 0);
        await ensureLevelTonePlaying("level-reverb100");
        const reverbLevels = await measureLevels("level-reverb100");
        tracker.step("remix-level-bass");
        await applySliders(1, 0, 1);
        await ensureLevelTonePlaying("level-bass100");
        const bassLevels = await measureLevels("level-bass100");
        tracker.step("remix-level-speed");
        await applySliders(0.5, 0, 0);
        await ensureLevelTonePlaying("level-speed05");
        const speedLevels = await measureLevels("level-speed05");
        tracker.step("remix-level-max");
        await applySliders(0.5, 1, 1);
        await ensureLevelTonePlaying("level-max");
        const maxLevels = await measureLevels("level-max");
        for (const [label, lv] of [
          ["reverb", reverbLevels],
          ["bass", bassLevels],
          ["speed", speedLevels],
          ["max", maxLevels],
        ]) {
          assert.ok(lv.rms > 0.01, `${label} RMS sessiz`);
          assert.ok(lv.peak <= 0.99, `${label} kirpma: ${lv.peak}`);
          const ratio = lv.rms / refLevels.rms;
          assert.ok(ratio >= 0.71 && ratio <= 1.41, `${label} RMS ±3dB disinda: ${lv.rms} / ${refLevels.rms}`);
        }
        evidence.reference = refLevels;

        tracker.step("remix-reset");
        await applySliders(0.5, 1, 1);
        await ensureMenuOpen();
        await page.getByRole("button", { name: "Sıfırla", exact: true }).click();
        await page.waitForFunction(
          (key) => {
            const raw = globalThis.localStorage.getItem(key);
            if (!raw) return false;
            try {
              const v = JSON.parse(raw);
              return v.speed === 1 && v.reverb === 0 && v.bass === 0;
            } catch (e) {
              return false;
            }
          },
          REMIX_KEY,
          { timeout: STEP_TIMEOUT },
        );
        const resetRaw = await readRemix();
        assert.deepStrictEqual(JSON.parse(resetRaw), DEFAULT_REMIX, "reset DEFAULT_REMIX degil");
        await page.waitForFunction(() => {
          const list = globalThis.__qaAudios || [];
          return list.length > 0 && list[list.length - 1].el.playbackRate === 1;
        }, null, { timeout: STEP_TIMEOUT });
        evidence.reset = JSON.parse(resetRaw);

        tracker.step("remix-console");
        evidence.consoleProblems = problems;
        assert.deepStrictEqual(problems, [], "console/pageerror");
        tracker.step("remix-screenshot");
        await ensureMenuOpen();
        await page.screenshot({ path: path.join(ARTIFACT_DIR, "remix-menu.png") });
        evidence.shot = "remix-menu.png";
        push({ name: "remix-effects", status: "PASS", evidence, completedSteps: tracker.finishedSteps() });
        await context.close();
      } catch (err) {
        push(failResult("remix-effects", tracker, evidence, err));
      }
    }
  } finally {
    await browser.close().catch(() => {});
    if (ownServer) await stopServer(ownServer);
  }

  const failed = results.filter((r) => r.status === "FAIL");
  const report = {
    baseUrl: BASE_URL,
    externalServer: externalUrl,
    browser: { executablePath: fullChromiumPath || null, note: browserNote },
    summary: { total: results.length, passed: results.length - failed.length, failed: failed.length },
    results,
    artifactsDir: ARTIFACT_DIR,
  };
  ensureDir(ARTIFACT_DIR);
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");

  const words = [
    "Turkify",
    "QA",
    "scripti",
    "hazir:",
    `${report.summary.passed}/${report.summary.total}`,
    "grup",
    "gecti,",
    `${failed.length}`,
    "kaldi.",
    "Rapor",
    "artifacts/turkify-v1/qa-report.json",
    "altinda.",
    "Calistirma",
    "dogrulanmadi.",
  ];
  console.log(words.join(" "));
  process.exitCode = failed.length > 0 ? 1 : 0;
}

module.exports = { main };

if (require.main === module) {
  main().catch((err) => {
    try {
      ensureDir(ARTIFACT_DIR);
      fs.writeFileSync(
        REPORT_PATH,
        JSON.stringify({ fatal: String(err && err.stack ? err.stack : err), results: [] }, null, 2),
        "utf8",
      );
    } catch (e) {
      /* rapor yazilamazsa sessiz gec */
    }
    console.log(`QA fatal hata: ${String(err && err.message ? err.message : err)}`);
    process.exitCode = 1;
  });
}
