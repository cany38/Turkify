import { expect, test, type Page } from "@playwright/test";

const COPY = {
  // Accessible names mirror the localized settings.dataDelete* copy in i18n.ts.
  tr: {
    locale: "tr",
    nav: "Ayarlar",
    settingsHeading: "Ses formatı",
    dangerTitle: "Tehlikeli bölge",
    open: "Verileri sil",
    dialogTitle: "Veriler silinsin mi?",
    cancel: "Vazgeç",
    continue: "Devam et",
    confirm: "Onayla",
    deleting: "Siliniyor…",
  },
  en: {
    locale: "en",
    nav: "Settings",
    settingsHeading: "Audio format",
    dangerTitle: "Danger zone",
    open: "Delete data",
    dialogTitle: "Delete your data?",
    cancel: "Cancel",
    continue: "Continue",
    confirm: "Confirm",
    deleting: "Deleting…",
  },
  az: {
    locale: "az",
    nav: "Parametrlər",
    settingsHeading: "Səs formatı",
    dangerTitle: "Təhlükəli zona",
    open: "Məlumatları sil",
    dialogTitle: "Məlumatlar silinsin?",
    cancel: "İmtina",
    continue: "Davam et",
    confirm: "Təsdiqlə",
    deleting: "Silinir…",
  },
} as const;

type LocaleKey = keyof typeof COPY;

async function openSettings(page: Page, copy: (typeof COPY)[LocaleKey]) {
  await page.addInitScript((locale) => {
    localStorage.setItem("turkify:locale:v1", locale);
  }, copy.locale);
  await page.goto("/");
  await expect(async () => {
    await page.getByRole("button", { name: copy.nav, exact: true }).click();
    await expect(page.getByRole("heading", { name: copy.settingsHeading })).toBeVisible();
  }).toPass({ timeout: 20_000 });
}

async function openDeleteDialog(page: Page, copy: (typeof COPY)[LocaleKey]) {
  await page.getByRole("button", { name: copy.open, exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/media/list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/library", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ state: null }),
    }),
  );
  await page.route("**/api/codec-migration", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: null }) }),
  );
});

test("destructive dialog traps focus, closes on Escape and restores its opener", async ({ page }) => {
  const copy = COPY.tr;
  await openSettings(page, copy);
  const opener = page.getByRole("button", { name: copy.open, exact: true });
  await openDeleteDialog(page, copy);

  const dialog = page.getByRole("dialog");
  const cancel = dialog.getByRole("button", { name: copy.cancel, exact: true });
  await expect(dialog.getByRole("heading", { name: copy.dialogTitle, exact: true })).toBeVisible();
  await expect(cancel).toBeFocused();
  // The backdrop must not add a second, screen-reader-visible Cancel button.
  await expect(page.getByRole("button", { name: copy.cancel, exact: true })).toHaveCount(1);

  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: copy.continue, exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("a failed delete keeps the dialog open and shows the error even after a backdrop click", async ({ page }) => {
  const copy = COPY.tr;
  await openSettings(page, copy);

  let releaseResponse: () => void = () => {};
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let deleteCalls = 0;
  await page.route("**/api/data/delete", async (route) => {
    deleteCalls += 1;
    await responseGate;
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: "disk offline" }),
    });
  });

  await openDeleteDialog(page, copy);
  await page.getByRole("button", { name: copy.continue, exact: true }).click();
  await page.getByRole("button", { name: copy.confirm, exact: true }).click();
  await expect(page.getByRole("button", { name: copy.deleting, exact: true })).toBeDisabled();

  // While the destructive request is in flight neither the backdrop nor
  // Escape may dismiss the dialog and hide its result.
  await page.mouse.click(4, 4);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeVisible();

  releaseResponse();
  await expect(page.getByRole("alert").filter({ hasText: "disk offline" })).toBeVisible();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: copy.confirm, exact: true })).toBeEnabled();
  expect(deleteCalls).toBe(1);

  await page.getByRole("button", { name: copy.cancel, exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const locale of ["en", "az"] as const) {
  test(`destructive settings copy is rendered in ${locale}`, async ({ page }) => {
    const copy = COPY[locale];
    await openSettings(page, copy);

    await expect(page.getByRole("heading", { name: copy.dangerTitle, exact: true })).toBeVisible();
    await openDeleteDialog(page, copy);

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: copy.dialogTitle, exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: copy.cancel, exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: copy.continue, exact: true }).click();
    await expect(dialog.getByRole("button", { name: copy.confirm, exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: copy.cancel, exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
}