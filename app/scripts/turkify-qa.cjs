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
  await page.getByRole("heading", { name: "İyi akşamlar" }).waitFor({ timeout: STEP_TIMEOUT });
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

async function main() {
  ensureDir(ARTIFACT_DIR);
  const results = [];
  const push = (entry) => {
    results.push(entry);
  };

  let ownServer = null;
  const externalUrl = Boolean(process.env.TURKIFY_QA_URL);
  if (!externalUrl) {
    ownServer = startOwnServer();
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });

  try {
    await waitServerReady(BASE_URL);

    /* Grup 1: responsive layout + console hatalari */
    try {
      const evidence = {};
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
        await gotoHome(page);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, vp.shot) });
        const overflow = await page.evaluate(
          () => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth + 1,
        );
        assert.strictEqual(overflow, false, `${vp.name} yatay tasma`);
        if (vp.name !== "desktop") {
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
        assert.deepStrictEqual(problems, [], `${vp.name} console/pageerror`);
        await context.close();
      }
      push({ name: "responsive-layout", status: "PASS", evidence });
    } catch (err) {
      push({ name: "responsive-layout", status: "FAIL", error: String(err && err.message ? err.message : err) });
    }

    /* Grup 2: navigation + Turkce arama + demo play disabled */
    try {
      const evidence = {};
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await gotoHome(page);
      await openView(page, "Ana gezinti", "Ara");
      await page.getByRole("heading", { name: "Ara" }).waitFor({ timeout: STEP_TIMEOUT });
      const searchInput = page.getByLabel("Parça ya da sanatçı ara");
      await searchInput.fill("IŞIL");
      const lowerHit = page
        .locator('section[aria-labelledby="search-results-title"]')
        .getByText("Gece Işıkları", { exact: false });
      await lowerHit.first().waitFor({ timeout: STEP_TIMEOUT });
      evidence.turkishUpper = await page
        .locator('section[aria-labelledby="search-results-title"]')
        .getByText(/sonuç/).first()
        .textContent();
      await searchInput.fill("IHLAMUR");
      await page
        .locator('section[aria-labelledby="search-results-title"]')
        .getByText("Ihlamur Kokusu")
        .first()
        .waitFor({ timeout: STEP_TIMEOUT });
      await searchInput.fill("zz-qqq-yok-123");
      await page.getByText(/için sonuç yok/).waitFor({ timeout: STEP_TIMEOUT });
      evidence.noResult = true;
      await openView(page, "Ana gezinti", "Ana Sayfa");
      const homeAll = page.locator('section[aria-labelledby="home-all-title"]');
      const demoPlay = homeAll.getByRole("button", { name: "Gece Işıkları çalınamaz, önizleme yok" });
      await demoPlay.waitFor({ timeout: STEP_TIMEOUT });
      assert.strictEqual(await demoPlay.isDisabled(), true, "demo play disabled degil");
      await demoPlay.click({ force: true }).catch(() => {});
      evidence.demoDisabled = true;
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "home-search.png") });
      push({ name: "navigation-search-demo", status: "PASS", evidence });
      await context.close();
    } catch (err) {
      push({ name: "navigation-search-demo", status: "FAIL", error: String(err && err.message ? err.message : err) });
    }

    /* Grup 3: begeni + playlist + storage saglamligi */
    try {
      const evidence = {};
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await gotoHome(page);
      const homeAll = page.locator('section[aria-labelledby="home-all-title"]');
      await homeAll.getByRole("button", { name: "Gece Işıkları parçasını beğen" }).click();
      await page.waitForFunction(
        (key) => (globalThis.localStorage.getItem(key) || "").includes("demo-01"),
        STORAGE_KEY,
        { timeout: STEP_TIMEOUT },
      );
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.getByRole("heading", { name: "İyi akşamlar" }).waitFor({ timeout: STEP_TIMEOUT });
      const payloadAfterReload = await readStoredPayload(page);
      assert.ok(payloadAfterReload && payloadAfterReload.includes("demo-01"), "like reload sonrasi yok");
      evidence.likePayload = payloadAfterReload;
      await openView(page, "Ana gezinti", "Beğendiklerim");
      await page.getByText("Gece Işıkları").first().waitFor({ timeout: STEP_TIMEOUT });

      await openView(page, "Ana gezinti", "Kitaplığım");
      const nameInput = page.getByLabel("Liste adı");
      await nameInput.fill("   ");
      await page.getByRole("button", { name: "Oluştur", exact: true }).click();
      await page.getByText("Liste adı boş olamaz.").waitFor({ timeout: STEP_TIMEOUT });
      await nameInput.fill("QA Liste");
      await page.getByRole("button", { name: "Oluştur", exact: true }).click();
      await page.getByText(/oluşturuldu/).waitFor({ timeout: STEP_TIMEOUT });
      await nameInput.fill("qa LİSTE");
      await page.getByRole("button", { name: "Oluştur", exact: true }).click();
      await page.getByText("Bu adda bir liste zaten var.").waitFor({ timeout: STEP_TIMEOUT });
      evidence.playlistValidation = true;

      await openView(page, "Ana gezinti", "Ana Sayfa");
      const homeAgain = page.locator('section[aria-labelledby="home-all-title"]');
      const addBtn = homeAgain.getByRole("button", { name: "Boğaz Esintisi parçasını listeye ekle" });
      await addBtn.click();
      const picker = page.locator("#playlist-picker-demo-02");
      await picker.waitFor({ timeout: STEP_TIMEOUT });
      await picker.selectOption({ label: "QA Liste" });
      await page.getByText(/listesine eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      await openView(page, "Ana gezinti", "Kitaplığım");
      await page.getByRole("button", { name: /QA Liste/ }).first().click();
      const removeBtn = page.getByRole("button", { name: "Boğaz Esintisi parçasını listeden çıkar" });
      await removeBtn.waitFor({ timeout: STEP_TIMEOUT });
      await removeBtn.click();
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.getByRole("heading", { name: "İyi akşamlar" }).waitFor({ timeout: STEP_TIMEOUT });
      const payloadFinal = await readStoredPayload(page);
      assert.ok(payloadFinal && payloadFinal.includes("QA Liste"), "playlist reload sonrasi yok");
      evidence.playlistPayload = payloadFinal;
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "library-playlists.png") });
      await context.close();

      /* Seed storage: v1 demo id yeni context, mount + reload korunur */
      const seedContext = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      await seedContext.addInitScript({
        content: `globalThis.localStorage.setItem(${JSON.stringify(STORAGE_KEY)}, ${JSON.stringify(
          JSON.stringify({ version: 1, likedIds: ["demo-03"], playlists: [] }),
        )});`,
      });
      const seedPage = await seedContext.newPage();
      await gotoHome(seedPage);
      const first = await readStoredPayload(seedPage);
      assert.ok(first && first.includes("demo-03"), "seed ilk mount silinmis");
      await seedPage.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await seedPage.getByRole("heading", { name: "İyi akşamlar" }).waitFor({ timeout: STEP_TIMEOUT });
      const second = await readStoredPayload(seedPage);
      assert.ok(second && second.includes("demo-03"), "seed reload silinmis");
      evidence.seedPayload = second;
      await seedContext.close();

      /* Corrupt JSON: crash yok */
      const badContext = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const badPage = await badContext.newPage();
      await gotoHome(badPage);
      await badPage.evaluate((key) => globalThis.localStorage.setItem(key, "{bozuk-json"), STORAGE_KEY);
      await badPage.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await badPage.getByRole("heading", { name: "İyi akşamlar" }).waitFor({ timeout: STEP_TIMEOUT });
      evidence.corruptOk = true;
      await badContext.close();

      push({ name: "likes-playlists-storage", status: "PASS", evidence });
    } catch (err) {
      push({ name: "likes-playlists-storage", status: "FAIL", error: String(err && err.message ? err.message : err) });
    }

    /* Grup 4: yerel yukleme + gercek playback + kaldirma + bozuk wav */
    try {
      const evidence = {};
      const wavA = writeFixture("qa-tone-a.wav", makeWavBuffer(3, 440));
      const wavB = writeFixture("qa-tone-b.wav", makeWavBuffer(3, 660));
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await gotoHome(page);
      await openView(page, "Ana gezinti", "Kitaplığım");
      await page.locator("#local-files").setInputFiles([wavA, wavB]);
      await page.getByText(/ses dosyası eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      const libSection = page.locator('section[aria-labelledby="library-local-title"]');
      await libSection.getByText("qa-tone-a").first().waitFor({ timeout: STEP_TIMEOUT });

      const playerRegion = page.getByRole("region", { name: "Çalar" });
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

      await playerRegion.locator("#volume").fill("30");
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => Math.abs(r.el.volume - 0.3) < 0.05);
      }, null, { timeout: STEP_TIMEOUT });
      await playerRegion.getByRole("button", { name: "Sessize al" }).click();
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.some((r) => r.el.muted === true);
      }, null, { timeout: STEP_TIMEOUT });
      evidence.volumeMuteOk = true;
      await playerRegion.getByRole("button", { name: "Sesi aç" }).click();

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
      await libSection.getByText("qa-tone-b").first().waitFor({ timeout: STEP_TIMEOUT });
      const removeTarget = await playerRegion.textContent();
      const activeTitle = (removeTarget || "").trim().slice(0, 24);
      const removeBtn = page.getByRole("button", { name: /dosyasını kaldır/ }).first();
      await removeBtn.click();
      await page.waitForFunction(() => {
        const list = globalThis.__qaAudios || [];
        return list.every((r) => r.el.paused === true && !(r.el.currentSrc || r.el.src));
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

      push({ name: "local-playback-lifecycle", status: "PASS", evidence });
      await context.close();
    } catch (err) {
      push({ name: "local-playback-lifecycle", status: "FAIL", error: String(err && err.message ? err.message : err) });
    }

    /* Grup 5: kalicilik disi objectURL + yeniden secim mesaji */
    try {
      const evidence = {};
      const wavC = writeFixture("qa-tone-c.wav", makeWavBuffer(2, 520));
      const context = await newTrackedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await gotoHome(page);
      await openView(page, "Ana gezinti", "Kitaplığım");
      await page.locator("#local-files").setInputFiles([wavC]);
      await page.getByText(/ses dosyası eklendi/).waitFor({ timeout: STEP_TIMEOUT });
      const stored = await readStoredPayload(page);
      if (stored) {
        assert.ok(!stored.includes("blob:") && !stored.includes("local-"), "objectURL/local id persist edilmis");
      }
      evidence.noPersist = true;
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
      await page.getByRole("heading", { name: "İyi akşamlar" }).waitFor({ timeout: STEP_TIMEOUT });
      await openView(page, "Ana gezinti", "Kitaplığım");
      await page
        .getByText(/sayfayı yenileyince listeden kalkar/)
        .waitFor({ timeout: STEP_TIMEOUT });
      await page.getByText(/Henüz dosya yok/).first().waitFor({ timeout: STEP_TIMEOUT });
      evidence.reselectMessage = true;
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "library-reselect.png") });
      push({ name: "session-persistence", status: "PASS", evidence });
      await context.close();
    } catch (err) {
      push({ name: "session-persistence", status: "FAIL", error: String(err && err.message ? err.message : err) });
    }
  } finally {
    await browser.close().catch(() => {});
    if (ownServer) await stopServer(ownServer);
  }

  const failed = results.filter((r) => r.status === "FAIL");
  const report = {
    baseUrl: BASE_URL,
    externalServer: externalUrl,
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
