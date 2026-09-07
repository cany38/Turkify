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

function writeFixture(name, buffer) {
  ensureDir(ARTIFACT_DIR);
  const filePath = path.join(ARTIFACT_DIR, name);
  fs.writeFileSync(filePath, buffer);
  return filePath;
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
      await page
        .getByText(/sayfayı yenileyince listeden kalkar/)
        .waitFor({ timeout: STEP_TIMEOUT });
      await page.getByText(/Henüz dosya yok/).first().waitFor({ timeout: STEP_TIMEOUT });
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
