import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// 127.0.0.1 kullanilirsa dev sunucusunun HMR soketi el sikismayi reddediyor,
// React hydrate olmuyor ve hicbir tiklama islemiyor. localhost ile sorun yok.
const APP_URL = process.env.TURKIFY_TEST_URL ?? "http://localhost:3405";


/**
 * Ayarlar'i acar ve gercekten acildigini dogrular.
 *
 * Playwright, sunucudan gelen HTML'deki dugmeyi React hydrate olmadan once
 * tiklayabiliyor; o an dinleyici bagli olmadigi icin tiklama bosa gidiyor ve
 * sayfa Ana Sayfa'da kaliyor. Bu yuzden tiklama, bolum gorunene kadar
 * tekrarlanir.
 */
async function openSettings(page: Page): Promise<void> {
  await expect(async () => {
    await page.getByRole("button", { name: "Ayarlar", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Ses formatı" })).toBeVisible();
  }).toPass({ timeout: 20_000 });
}


test.beforeEach(async ({ page }) => {
  // Bu dosyadaki etiketler Turkce; sayfa varsayilan (Ingilizce) dile dusmesin
  // diye dili sayfa acilmadan once sabitliyoruz.
  await page.addInitScript(() => localStorage.setItem("turkify:locale:v1", "tr"));
  await page.route("**/api/media/list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "[]" }),
  );
});

test("song remix persists without replacing the general remix", async ({ page }) => {
  await page.addInitScript(() => {
    // The home tab opens on Liked, and the live library has likes, so the
    // mocked songs would never show. Seed a library where they are the likes.
    localStorage.setItem("turkify:library:v1", JSON.stringify({
      version: 1, likedIds: ["disk-one.mp3", "disk-two.mp3"], removedTrackIds: [], playlists: [], externalTracks: [],
    }));
    if (!localStorage.getItem("turkify:remix:v1")) localStorage.setItem("turkify:remix:v1", JSON.stringify({ speed: 0.9, reverb: 0, bass: 0 }));
  });
  // The server's own library must not overwrite the seeded one.
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: null }) }),
  );
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [
    { fileName: "one.mp3", title: "Remix One", artist: "Test", album: "Test", size: 2048, modifiedAt: 1 },
    { fileName: "two.mp3", title: "Remix Two", artist: "Test", album: "Test", size: 2048, modifiedAt: 1 },
  ] }));
  await page.goto(APP_URL);
  await page.getByRole("button", { name: /Remix One.*çal/i }).first().click();
  await page.getByRole("button", { name: "Remix ayarları" }).click();
  await expect(page.locator("#remix-speed")).toHaveValue("0.9");
  await page.locator("#remix-speed").fill("0.7");
  await page.getByRole("button", { name: "Varsayılan yap", exact: true }).click();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("turkify:remix:v1")!).speed)).toBe(0.9);
  await page.reload();
  await page.getByRole("button", { name: /Remix One.*çal/i }).first().click();
  await page.getByRole("button", { name: "Remix ayarları" }).click();
  await expect(page.locator("#remix-speed")).toHaveValue("0.7");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Remix Two.*çal/i }).first().click();
  await page.getByRole("button", { name: "Remix ayarları" }).click();
  await expect(page.locator("#remix-speed")).toHaveValue("0.9");
});

test("retry completion refreshes the library again", async ({ page }) => {
  let reads = 0;
  let retried = false;
  await page.route("**/api/media/list", (route) => {
    reads += 1;
    return route.fulfill({ json: [] });
  });
  await page.route("**/api/codec-migration", (route) => {
    const post = route.request().method() === "POST";
    if (post) retried = true;
    return route.fulfill({ json: { job: {
      id: "retry-job", format: "opus", state: post ? "running" : "completed",
      total: 1, completed: post ? 0 : 1, succeeded: retried ? 1 : 0,
      skipped: 0, failed: retried ? 0 : 1, percent: post ? 0 : 100,
      manualCount: 0, failures: retried ? [] : [{ libraryId: "one", title: "Failed song", code: "download_failed", message: "Failed" }],
    } } });
  });
  await page.goto(APP_URL);
  await openSettings(page);
  await expect.poll(() => reads).toBeGreaterThan(1);
  const beforeRetry = reads;
  await page.getByRole("button", { name: "Başarısızları tekrar dene" }).click();
  await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(beforeRetry);
});

test("failed upload is reported instead of counted as added", async ({ page }) => {
  await page.route("**/api/media/save?*", (route) => route.fulfill({ status: 413, json: { error: "Too large" } }));
  await page.goto(APP_URL);
  await expect(async () => {
    await page.getByRole("button", { name: "Kitaplığım", exact: true }).click();
    await expect(page.locator('input[type="file"]').first()).toBeAttached();
  }).toPass();
  await page.locator('input[type="file"]').first().setInputFiles({ name: "failed.mp3", mimeType: "audio/mpeg", buffer: Buffer.alloc(2048) });
  await expect(page.getByRole("alert").filter({ hasText: "failed.mp3" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /eklendi/ })).toHaveCount(0);
});

test("failed deletion preserves likes and playlist membership", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("turkify:library:v1", JSON.stringify({
    version: 1, likedIds: ["disk-protected.mp3"], removedTrackIds: [],
    playlists: [{ id: "test-list", name: "Test list", trackIds: ["disk-protected.mp3"], createdAt: 1 }],
  })));
  await page.route("**/api/media/list", (route) => route.fulfill({ json: [{ fileName: "protected.mp3", title: "Protected song", artist: "Test", album: "Test", size: 2048, modifiedAt: 1 }] }));
  await page.route("**/api/media/delete", (route) => route.fulfill({ status: 500, json: { error: "Locked file" } }));
  // Sunucu senkronu testin yerel kaydini ezmesin / gercek dosyaya yazmasin
  // diye kutuphane API'si iki yonde de bos doner.
  await page.route("**/api/library", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ state: null }),
    }),
  );
  await page.goto(APP_URL);
  // This copy's rows carry no bin button; removal lives in the row's menu.
  const row = page.getByRole("list", { name: "Parça listesi" }).first()
    .getByRole("listitem").filter({ hasText: "Protected song" });
  await expect(async () => {
    await row.scrollIntoViewIfNeeded();
    await page.waitForTimeout(120);
    await row.click({ button: "right" });
    await expect(page.getByRole("dialog", { name: "Protected song için seçenekler" })).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("dialog", { name: "Protected song için seçenekler" })
    .getByRole("button", { name: "Kitaplıktan kaldır" }).click();
  // Removal asks for confirmation first; the alert only follows the confirm.
  await page.getByRole("dialog").getByRole("button", { name: "Sil", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Protected song" })).toBeVisible();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("turkify:library:v1")!));
  expect(stored.likedIds).toContain("disk-protected.mp3");
  expect(stored.playlists[0].trackIds).toContain("disk-protected.mp3");
});

test("future-only codec change persists without starting migration", async ({ page }) => {
  let postCount = 0;
  await page.route("**/api/codec-migration", async (route) => {
    if (route.request().method() === "POST") postCount += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ job: null }),
    });
  });
  await page.goto(APP_URL);
  // Opus is the default now; start from an explicit AAC choice.
  await page.evaluate(() => localStorage.setItem("turkify:audio-format:v1", "aac"));
  await page.reload();
  await openSettings(page);

  await expect(page.getByRole("radio", { name: /AAC/ })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("radio", { name: /Opus/ }).click();
  await expect(page.getByRole("dialog")).toContainText("Mevcut indirilmiş şarkıları");
  await page.getByRole("button", { name: "Yalnızca bundan sonra" }).click();

  await expect(page.getByRole("radio", { name: /Opus/ })).toHaveAttribute("aria-checked", "true");
  expect(postCount).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem("turkify:audio-format:v1"))).toBe("opus");
});

test("migration progress, manual upload note and failures remain visible", async ({ page }) => {
  // Is, ancak baslatildiktan (POST) sonra tamamlanmis sayilir. Sayac GET'e
  // baglanirsa goto + reload ikinci sorguyu tetikleyip isi daha baslamadan
  // "completed" gosteriyor; radio grubu yerine hata listesi cikiyor.
  let migrationStarted = false;
  await page.route("**/api/codec-migration", async (route) => {
    if (route.request().method() === "POST") {
      migrationStarted = true;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          job: {
            id: "job-ui",
            format: "opus",
            state: "running",
            total: 4,
            completed: 2,
            succeeded: 2,
            skipped: 0,
            failed: 0,
            percent: 50,
            currentTitle: "Çok Uzun Bir Şarkı Adı ile Devam Eden Test Kaydı",
            manualCount: 2,
            failures: [],
          },
        }),
      });
      return;
    }
    const completed = migrationStarted;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job: completed
          ? {
              id: "job-ui",
              format: "opus",
              state: "completed",
              total: 4,
              completed: 4,
              succeeded: 3,
              skipped: 0,
              failed: 1,
              percent: 100,
              manualCount: 2,
              failures: [
                {
                  libraryId: "failed-one",
                  title: "İndirilemeyen Şarkı",
                  code: "download_failed",
                  message: "Kaynak indirilemedi.",
                },
              ],
            }
          : null,
      }),
    });
  });

  await page.goto(APP_URL);
  await page.evaluate(() => localStorage.setItem("turkify:audio-format:v1", "aac"));
  await page.reload();
  await openSettings(page);
  await page.getByRole("radio", { name: /Opus/ }).click();
  await page.getByRole("button", { name: "Mevcut şarkıları da dönüştür" }).click();

  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  await expect(page.getByText("2 elle yüklenen şarkı değişmeden kalacak.")).toBeVisible();
  // Polling aralığı boş durumda 4sn'ye kadar çıkar; POST sonrası ilk yenileme
  // bu pencereye takılabileceği için marj geniş tutulur.
  await expect(page.getByText("İndirilemeyen Şarkı")).toBeVisible({ timeout: 12_000 });
  await expect(page.getByRole("button", { name: "Başarısızları tekrar dene" })).toBeVisible();
});

test("failed codec storage keeps the confirmation open with an error", async ({ page }) => {
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === "turkify:audio-format:v1") {
        throw new DOMException("QuotaExceededError", "QuotaExceededError");
      }
      return original.call(this, key, value);
    };
  });
  await page.goto(APP_URL);
  await openSettings(page);

  await page.getByRole("radio", { name: /AAC/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Yalnızca bundan sonra" }).click();

  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Ses formatı kaydedilemedi" }),
  ).toBeVisible();
  await expect(page.getByRole("radio", { name: /Opus/ })).toHaveAttribute("aria-checked", "true");

  await page.getByRole("dialog").getByRole("button", { name: "Vazgeç", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("radio", { name: /AAC/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Ses formatı kaydedilemedi" }),
  ).toHaveCount(0);
});

test("codec radio group supports arrow-key navigation and focus", async ({ page }) => {
  await page.goto(APP_URL);
  await openSettings(page);

  const opus = page.getByRole("radio", { name: /Opus/ });
  const aac = page.getByRole("radio", { name: /AAC/ });
  await expect(opus).toHaveAttribute("aria-checked", "true");
  await expect(aac).toHaveAttribute("tabindex", "-1");

  await opus.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Yalnızca bundan sonra" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(aac).toBeFocused();
});
