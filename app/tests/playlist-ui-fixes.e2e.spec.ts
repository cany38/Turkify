import { expect, test, type Page } from "@playwright/test";

import type { LibraryState } from "../src/lib/types";

const APP_URL = process.env.TURKIFY_E2E_URL ?? "http://127.0.0.1:3404/pwa";

const files = [
  {
    fileName: "First.m4a",
    title: "First Song",
    artist: "Road Artist",
    album: "Road Album",
    duration: 180,
    size: 4096,
    modifiedAt: 2,
    libraryId: "first",
    externalId: "youtube-first",
  },
  {
    fileName: "Second.m4a",
    title: "Second Song",
    artist: "Road Artist",
    album: "Road Album",
    duration: 181,
    size: 4096,
    modifiedAt: 1,
    libraryId: "second",
  },
];

const state: LibraryState = {
  likedIds: [],
  removedTrackIds: [],
  externalTracks: [],
  playlists: [
    {
      id: "road",
      name: "Road List",
      // The downloaded file is in the list through its catalog id.
      trackIds: ["youtube-first"],
      createdAt: 1,
    },
  ],
};

async function openLibrary(page: Page) {
  await page.getByRole("button", { name: "Your Library", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Playlists (1)" })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("turkify:locale:v1", "en");
  });
  await page.route("**/api/**", (route) =>
    route.request().method() === "GET"
      ? route.continue()
      : route.fulfill({ status: 200, json: {} }),
  );
  await page.route("**/api/library", (route) =>
    route.fulfill({ status: 200, json: { state, revision: 1 } }),
  );
  await page.route("**/api/media/list", (route) =>
    route.fulfill({ status: 200, json: files }),
  );
  await page.route("**/api/media?**", (route) =>
    route.fulfill({ status: 200, body: "" }),
  );
});

test("playlist dialogs move focus in and restore it on close", async ({ page }) => {
  await page.goto(APP_URL);
  await openLibrary(page);

  const createButton = page.getByRole("button", { name: "Create a new playlist" });
  await createButton.click();
  const createDialog = page.getByRole("dialog", { name: "Create a new playlist" });
  const nameInput = createDialog.getByRole("textbox", { name: "Playlist name" });
  await expect(nameInput).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(createDialog).toBeHidden();
  await expect(createButton).toBeFocused();

  const addButton = page.getByRole("button", { name: "Add songs: Road List" });
  await addButton.click();
  const search = page.getByRole("searchbox", { name: /Search songs/ });
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(addButton).toBeFocused();

  const deleteButton = page.getByRole("button", { name: "Delete Road List playlist" });
  await deleteButton.click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole("button", { name: "Yes", exact: true })).toBeFocused();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(deleteButton).toBeFocused();
});

test("add-songs feedback stays with its playlist and uses the singular", async ({ page }) => {
  await page.goto(APP_URL);
  await openLibrary(page);

  // Keep the create form open to prove the add result does not render inside it.
  await page.getByRole("button", { name: "Create a new playlist" }).click();
  const createDialog = page.getByRole("dialog", { name: "Create a new playlist" });
  await page.getByRole("button", { name: "Add songs: Road List" }).click();
  await page.getByRole("checkbox", { name: "Second Song" }).click({ force: true });
  await page.getByRole("button", { name: "Add (1)", exact: true }).click();

  const message = '1 song added to "Road List".';
  await expect(page.getByRole("status").filter({ hasText: message })).toBeVisible();
  await expect(createDialog).not.toContainText(message);
});

test("the track picker shows alias membership and toggles the existing alias", async ({ page }) => {
  await page.goto(APP_URL);
  await openLibrary(page);

  await page.getByRole("button", { name: "Add First Song to a playlist" }).click();
  const pickerRow = page.getByRole("button", { name: /Road List \(1 song\)/ });
  await expect(pickerRow).toHaveAttribute("aria-pressed", "true");
  await pickerRow.click();
  await expect(page.getByRole("status").filter({ hasText: 'Removed from "Road List".' })).toBeVisible();
  const updatedRow = page.getByRole("button", { name: /Road List \(\d+ songs?\)/ });
  await expect(updatedRow).toHaveAttribute("aria-pressed", "false");
});

test("a pristine edit form follows a synced rename instead of overwriting it", async ({ page }) => {
  await page.goto(APP_URL);
  await openLibrary(page);

  const card = page.getByTitle("Road List", { exact: true }).first();
  await card.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Edit playlist", exact: true }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit playlist" });
  const nameInput = editDialog.getByRole("textbox", { name: "Playlist name" });
  await expect(nameInput).toHaveValue("Road List");

  await page.evaluate(() => {
    const key = "turkify:library:v1";
    const next = {
      version: 1,
      likedIds: [],
      removedTrackIds: [],
      externalTracks: [],
      playlists: [
        {
          id: "road",
          name: "Synced Name",
          trackIds: ["youtube-first"],
          createdAt: 1,
        },
      ],
    };
    localStorage.setItem(key, JSON.stringify(next));
    window.dispatchEvent(
      new StorageEvent("storage", { key, newValue: JSON.stringify(next) }),
    );
  });
  await expect(nameInput).toHaveValue("Synced Name");
  await editDialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editDialog).toBeHidden();
  await expect(page.getByRole("heading", { name: "Synced Name" })).toBeVisible();
});

async function openTrackMenu(page: Page, title: string) {
  const list = page.getByRole("list", { name: "Track list" }).first();
  const target = list.getByRole("listitem").filter({ hasText: title });
  const menu = page.getByRole("dialog", { name: `Options for ${title}` });
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error(`row ${title} has no box`);
  const at = {
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  };
  await expect(async () => {
    await target.dispatchEvent("contextmenu", at);
    await expect(menu).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  return { menu, target };
}

test("track action menu restores focus and keeps 44px touch targets", async ({ page }) => {
  await page.goto(APP_URL);
  await openLibrary(page);

  const list = page.getByRole("list", { name: "Track list" }).first();
  const target = list.getByRole("listitem").filter({ hasText: "First Song" });
  const play = target.getByRole("button", { name: "Play First Song" });
  await play.focus();
  const box = await target.boundingBox();
  if (!box) throw new Error("track row has no box");
  const menu = page.getByRole("dialog", { name: "Options for First Song" });
  await target.dispatchEvent("contextmenu", {
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  });
  await expect(menu).toBeVisible();

  for (const name of [
    "Add to queue",
    "Like",
    "Add to playlist",
    "Remove from library",
    "Close",
  ]) {
    const targetBox = await menu.getByRole("button", { name, exact: true }).boundingBox();
    expect(targetBox, name).not.toBeNull();
    expect(targetBox!.width, name).toBeGreaterThanOrEqual(44);
    expect(targetBox!.height, name).toBeGreaterThanOrEqual(44);
  }

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(play).toBeFocused();
});

test("the queue result updates the menu's accessible name and live region", async ({ page }) => {
  await page.goto(APP_URL);
  await openLibrary(page);

  const list = page.getByRole("list", { name: "Track list" }).first();
  await list.getByRole("listitem").filter({ hasText: "First Song" })
    .getByRole("button", { name: "Play First Song" }).click();
  const { menu } = await openTrackMenu(page, "Second Song");
  await menu.getByRole("button", { name: "Add to queue", exact: true }).click();
  await expect(menu.getByRole("button", { name: "Added", exact: true })).toBeVisible();
  await expect(menu.getByRole("status")).toHaveText("Added");
});

test("player title and artist stay visible at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(APP_URL);
  await page
    .getByRole("navigation", { name: "Mobile navigation" })
    .getByRole("button", { name: "Library", exact: true })
    .click();
  await expect(page.getByRole("heading", { name: "Playlists (1)" })).toBeVisible();

  const list = page.getByRole("list", { name: "Track list" }).first();
  await list
    .getByRole("listitem")
    .filter({ hasText: "First Song" })
    .getByRole("button", { name: "Play First Song" })
    .dispatchEvent("click");
  const player = page.getByRole("region", { name: "Player" });
  await expect(player).toContainText("First Song");

  const title = player.getByText("First Song", { exact: true }).first();
  const artist = player.getByText("Road Artist", { exact: true }).first();
  await expect(title).toBeVisible();
  await expect(artist).toBeVisible();
  const titleBox = await title.boundingBox();
  const artistBox = await artist.boundingBox();
  expect(titleBox && titleBox.width > 20).toBe(true);
  expect(artistBox && artistBox.width > 20).toBe(true);

  const buttons = player.locator("button");
  for (let index = 0; index < (await buttons.count()); index++) {
    const box = await buttons.nth(index).boundingBox();
    if (!box) continue;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }
});