/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve(__dirname, "../.playwright");
const { chromium } = require("@playwright/test");

const PORT = 3211;
const URL = `http://127.0.0.1:${PORT}`;
const STORAGE_KEY = "turkify:library:v1";
const OUT = path.resolve(__dirname, "../artifacts/turkify-repeat-delete");
const PLAYLIST = {
  id: "pl-repeat-qa",
  name: "Döngü QA",
  trackIds: ["bu-partide-yalnizsin", "rondo-alla-turca"],
  createdAt: 1,
};

const AUDIO_TRACE = `(() => {
  const OriginalAudio = globalThis.Audio;
  globalThis.__repeatQaEvents = [];
  globalThis.__repeatQaAudio = null;
  function TrackedAudio(...args) {
    const element = new OriginalAudio(...args);
    globalThis.__repeatQaAudio = element;
    for (const name of ["play", "pause", "ended", "error"]) {
      element.addEventListener(name, () => {
        globalThis.__repeatQaEvents.push({
          name,
          src: element.currentSrc || element.src || "",
          time: element.currentTime,
        });
      });
    }
    return element;
  }
  TrackedAudio.prototype = OriginalAudio.prototype;
  globalThis.Audio = TrackedAudio;
})();`;

async function waitForServer() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(URL);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("Turkify test sunucusu açılamadı");
}

function startServer() {
  const next = path.resolve(__dirname, "../node_modules/next/dist/bin/next");
  return spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(PORT)], {
    cwd: path.resolve(__dirname, ".."),
    windowsHide: true,
    stdio: "ignore",
  });
}

async function stopServer(server) {
  if (!server || server.killed) return;
  server.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function openPage(browser, viewport = { width: 1280, height: 820 }) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(AUDIO_TRACE);
  const page = await context.newPage();
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.locator("#home-title").waitFor();
  return { context, page };
}

async function seed(page, value) {
  await page.waitForTimeout(150);
  await page.evaluate(([key, payload]) => {
    localStorage.setItem(key, JSON.stringify(payload));
  }, [STORAGE_KEY, value]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#home-title").waitFor();
}

async function openPlaylist(page) {
  await page.getByRole("navigation", { name: "Ana gezinti" })
    .getByRole("button", { name: "Kitaplığım", exact: true }).click();
  await page.getByRole("button", { name: "Döngü QA 2 parça", exact: true }).click();
  await page.getByRole("heading", { name: "Döngü QA", exact: true }).last().waitFor();
}

async function currentTitle(page) {
  return (await page.getByRole("region", { name: "Çalar", exact: true }).locator("p").first().textContent()).trim();
}

function firstTrackList(page) {
  return page.getByRole("list", { name: "Parça listesi" }).first();
}

async function finishCurrent(page) {
  await page.waitForFunction(() => {
    const audio = globalThis.__repeatQaAudio;
    return audio && Number.isFinite(audio.duration) && audio.duration > 1;
  });
  await page.evaluate(() => {
    const audio = globalThis.__repeatQaAudio;
    audio.currentTime = Math.max(0, audio.duration - 0.18);
    void audio.play();
  });
}

async function testRowTargetAndActions(browser) {
  const { context, page } = await openPage(browser);
  try {
    const title = "Bu Partide Yalnızsın (Orkestral)";
    const rowButton = firstTrackList(page).getByRole("button", {
      name: `${title} parçasını çal`,
    });
    const rowBox = await rowButton.boundingBox();
    assert.ok(rowBox && rowBox.width > 500, "satır çalma hedefi tam genişlikte değil");
    await page.mouse.click(rowBox.x + 3, rowBox.y + rowBox.height / 2);
    await page.waitForFunction((expected) => {
      const region = document.querySelector('[role="region"][aria-label="Çalar"]');
      return region && region.textContent.includes(expected);
    }, title);

    const duration = page.getByText("4:03", { exact: true });
    const durationBox = await duration.boundingBox();
    assert.ok(durationBox, "süre alanı bulunamadı");
    await page.mouse.click(
      durationBox.x + durationBox.width / 2,
      durationBox.y + durationBox.height / 2,
    );
    await page.waitForFunction(() => {
      const region = document.querySelector('[role="region"][aria-label="Çalar"]');
      return region && region.textContent.includes("Rondo Alla Turca");
    });
  } finally {
    await context.close();
  }

  const fresh = await openPage(browser);
  try {
    const list = firstTrackList(fresh.page);
    await list.getByRole("button", { name: "Ben Böyleyim parçasını beğen" }).click();
    assert.strictEqual(await currentTitle(fresh.page), "Çalmak için bir parça seç");
    await list.getByRole("button", { name: "Ben Böyleyim parçasını listeye ekle" }).click();
    assert.strictEqual(await currentTitle(fresh.page), "Çalmak için bir parça seç");
    await list.getByRole("button", { name: "Rondo Alla Turca parçasını kitaplıktan kaldır" }).click();
    assert.strictEqual(await currentTitle(fresh.page), "Çalmak için bir parça seç");
  } finally {
    await fresh.context.close();
  }
}

async function testRepeatModes(browser) {
  const gray = await openPage(browser);
  try {
    await seed(gray.page, { version: 1, likedIds: [], playlists: [PLAYLIST] });
    await openPlaylist(gray.page);
    const repeat = gray.page.locator("[data-repeat-mode]");
    assert.strictEqual(await repeat.getAttribute("data-repeat-mode"), "off");
    assert.strictEqual(await repeat.evaluate((el) => getComputedStyle(el).color), "rgb(179, 179, 179)");
    await gray.page.getByRole("button", { name: "Bu Partide Yalnızsın (Orkestral) parçasını çal" }).click();
    await gray.page.getByRole("button", { name: "Sonraki parça" }).click();
    await finishCurrent(gray.page);
    await gray.page.waitForFunction(() => {
      const region = document.querySelector('[role="region"][aria-label="Çalar"]');
      return region && region.textContent.includes("Clair de Lune");
    });
  } finally {
    await gray.context.close();
  }

  const green = await openPage(browser);
  try {
    await seed(green.page, { version: 1, likedIds: [], playlists: [PLAYLIST] });
    await openPlaylist(green.page);
    const repeat = green.page.locator("[data-repeat-mode]");
    await repeat.click();
    assert.strictEqual(await repeat.getAttribute("data-repeat-mode"), "context");
    await green.page.waitForTimeout(200);
    assert.strictEqual(
      await repeat.evaluate((el) => getComputedStyle(el).color),
      "rgb(29, 185, 84)",
      `repeat class: ${await repeat.getAttribute("class")}`,
    );
    await green.page.getByRole("button", { name: "Bu Partide Yalnızsın (Orkestral) parçasını çal" }).click();
    await green.page.getByRole("button", { name: "Sonraki parça" }).click();
    await finishCurrent(green.page);
    await green.page.waitForFunction(() => {
      const region = document.querySelector('[role="region"][aria-label="Çalar"]');
      return region && region.textContent.includes("Bu Partide Yalnızsın (Orkestral)");
    });
  } finally {
    await green.context.close();
  }

  const purple = await openPage(browser);
  try {
    await seed(purple.page, { version: 1, likedIds: [], playlists: [PLAYLIST] });
    await openPlaylist(purple.page);
    const repeat = purple.page.locator("[data-repeat-mode]");
    await repeat.click();
    await repeat.click();
    assert.strictEqual(await repeat.getAttribute("data-repeat-mode"), "one");
    await purple.page.waitForTimeout(200);
    assert.strictEqual(await repeat.evaluate((el) => getComputedStyle(el).color), "rgb(168, 85, 247)");
    assert.strictEqual((await repeat.locator("text").textContent()).trim(), "1");
    await purple.page.getByRole("button", { name: "Bu Partide Yalnızsın (Orkestral) parçasını çal" }).click();
    const before = await purple.page.evaluate(() =>
      globalThis.__repeatQaEvents.filter((event) => event.name === "play").length,
    );
    await finishCurrent(purple.page);
    await purple.page.waitForFunction((count) =>
      globalThis.__repeatQaEvents.filter((event) => event.name === "play").length > count,
    before);
    assert.strictEqual(await currentTitle(purple.page), "Bu Partide Yalnızsın (Orkestral)");
    await purple.page.getByRole("button", { name: "Sonraki parça" }).click();
    await purple.page.waitForFunction(() => {
      const region = document.querySelector('[role="region"][aria-label="Çalar"]');
      return region && region.textContent.includes("Rondo Alla Turca");
    });
  } finally {
    await purple.context.close();
  }
}

async function testRemovalPersistence(browser) {
  const { context, page } = await openPage(browser);
  try {
    const legacy = {
      version: 1,
      likedIds: ["rondo-alla-turca"],
      playlists: [PLAYLIST],
    };
    await seed(page, legacy);
    await firstTrackList(page).getByRole("button", {
      name: "Ben Böyleyim parçasını kitaplıktan kaldır",
    }).click();
    const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), STORAGE_KEY);
    assert.deepStrictEqual(stored.likedIds, legacy.likedIds);
    assert.deepStrictEqual(stored.playlists, legacy.playlists);
    assert.ok(stored.removedTrackIds.includes("ben-boyleyim"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#home-title").waitFor();
    assert.strictEqual(
      await firstTrackList(page).getByRole("button", { name: "Ben Böyleyim parçasını çal" }).count(),
      0,
    );

    await openPlaylist(page);
    await page.getByRole("button", {
      name: "Bu Partide Yalnızsın (Orkestral) parçasını listeden çıkar",
    }).click();
    const afterPlaylistRemoval = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)),
      STORAGE_KEY,
    );
    assert.deepStrictEqual(afterPlaylistRemoval.likedIds, legacy.likedIds);
    assert.deepStrictEqual(afterPlaylistRemoval.playlists[0].trackIds, ["rondo-alla-turca"]);
  } finally {
    await context.close();
  }
}

async function captureLayouts(browser) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const viewport of [
    { width: 360, height: 800, name: "mobile" },
    { width: 1440, height: 900, name: "desktop" },
  ]) {
    const { context, page } = await openPage(browser, viewport);
    try {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(overflow <= 1, `${viewport.name} yatay taşma: ${overflow}px`);
      await page.screenshot({ path: path.join(OUT, `${viewport.name}.png`), fullPage: true });
    } finally {
      await context.close();
    }
  }
}

async function main() {
  const server = startServer();
  let browser;
  try {
    await waitForServer();
    browser = await chromium.launch({
      headless: true,
      args: ["--autoplay-policy=no-user-gesture-required"],
    });
    await testRowTargetAndActions(browser);
    await testRepeatModes(browser);
    await testRemovalPersistence(browser);
    await captureLayouts(browser);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(
      path.join(OUT, "report.json"),
      JSON.stringify({ passed: true, groups: 4, generatedAt: new Date().toISOString() }, null, 2),
      "utf8",
    );
    console.log("Turkify repeat/delete QA: 4/4 grup geçti.");
  } finally {
    if (browser) await browser.close();
    await stopServer(server);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
