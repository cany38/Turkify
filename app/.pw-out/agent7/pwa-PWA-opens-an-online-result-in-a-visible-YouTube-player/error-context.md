# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: pwa.spec.ts >> PWA opens an online result in a visible YouTube player
- Location: tests\pwa.spec.ts:63:5

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: getByText('Tap a row to open it in the visible YouTube player.')
Expected: visible
Timeout: 5000ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" getByText('Tap a row to open it in the visible YouTube player.') with timeout 5000ms
  - waiting for getByText('Tap a row to open it in the visible YouTube player.')

```

```yaml
- navigation "Main navigation":
  - paragraph: Turkify
  - list:
    - listitem:
      - button "Home"
    - listitem:
      - button "Search"
    - listitem:
      - button "Your Library"
    - listitem:
      - button "Settings"
  - heading "Playlists" [level=2]
  - paragraph: No playlists yet. Create one from your library.
- main:
  - region "Search":
    - heading "Search" [level=1]
    - search:
      - text: Search songs or artists
      - combobox "Search songs or artists": example
      - button "Clear search": Clear
    - checkbox "Local" [checked]
    - text: Local
    - checkbox "YouTube" [checked]
    - text: YouTube
    - checkbox "Spotify" [checked]
    - text: Spotify
    - checkbox "YouTube link"
    - text: YouTube link
  - region "0 results":
    - heading "0 results" [level=2]
    - status: No results for “example”. Try another song or artist.
  - heading "1 result" [level=2]
  - list "Track list":
    - listitem:
      - button "Play Example song"
      - text: 1 Example song Example artist • YouTube 3:32
      - button "Like Example song"
      - button "Add Example song to a playlist"
      - text: YouTube
  - region "YouTube connection":
    - heading "YouTube connection" [level=2]
    - paragraph: A YouTube API key is needed for YouTube search. The key is stored only in this browser and never saved anywhere else.
    - list:
      - listitem: Go to console.cloud.google.com and create a new project.
      - listitem: Open the APIs & Services > Library page.
      - listitem: Search for “YouTube Data API v3” and enable it with Enable.
      - listitem: Choose Create credentials > API key from APIs & Services > Credentials.
      - listitem: "In the dialog, give it a name (for example: Turkify). Do NOT tick “Authenticate API calls through a service account”; that option is for Vertex/Gemini and breaks the key for YouTube."
      - listitem: "Under API restrictions keep YouTube Data API v3 selected. Under Application restrictions pick None: the call is made by your own server, not the browser, so Websites would fail with 403 for a missing referrer."
      - listitem: Press Create, copy the generated key, paste it into the box below and press Verify and save.
    - text: API key
    - textbox "API key":
      - /placeholder: YouTube API key
    - paragraph: Verification
    - list:
      - listitem:
        - img "pending"
        - text: Format check
      - listitem:
        - img "pending"
        - text: Does Google accept the key
    - paragraph: Verification uses a 1-quota-unit videos.list call; a real search trial is deliberately skipped because it would cost 100 units.
    - button "Verify and save"
- 'complementary "YouTube: Example song"':
  - paragraph: Example song
  - button "YouTube oynatıcıyı kapat"
  - iframe
- region "Player":
  - paragraph: Pick a song to play
  - button "Remix settings"
  - button "Shuffle is off; shuffle the playlist"
  - button "Previous track" [disabled]
  - button "No track to play" [disabled]
  - button "Next track" [disabled]
  - button "Repeat is off; turn on playlist repeat"
  - button "Song options" [disabled]
  - text: "--:-- Track position"
  - slider "Track position" [disabled]: "0"
  - text: "--:--"
  - button "Mute"
  - text: Volume
  - slider "Volume": "90"
- alert
```

# Test source

```ts
  1  | import { expect, test } from "@playwright/test";
  2  | 
  3  | const TINY_M4A = Buffer.from(
  4  |   "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAyttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAA+gABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACVXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAA+gAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAPoAAAQAAAEAAAAAAc1tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAKxEAAAvEVXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAF4bWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAE8c3RibAAAAGpzdHNkAAAAAAAAAAEAAABabXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAAKxEAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAAPoAAAAKLQWAgIAFEhBW5QAGgICAAQIAAAAgc3R0cwAAAAAAAAACAAAACwAABAAAAAABAAADEQAAABxzdHNjAAAAAAAAAAEAAAABAAAADAAAAAEAAABEc3RzegAAAAAAAAAAAAAADAAAABcAAAAGAAAABgAAAAYAAAAGAAAABgAAAAYAAAAGAAAABgAAAAYAAAAGAAAABgAAABRzdGNvAAAAAAAAAAEAAANXAAAAGnNncGQBAAAAcm9sbAAAAAIAAAAB//8AAAAcc2JncAAAAAByb2xsAAAAAQAAAAwAAAABAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2MC4xNi4xMDAAAAAIZnJlZQAAAGFtZGF03gIATGF2YzYwLjMxLjEwMgBCIAjBGDghEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBwhEARgjBw=",
  5  |   "base64",
  6  | );
  7  | 
  8  | async function openLibrary(page: import("@playwright/test").Page) {
  9  |   await page.getByRole("button", { name: "Your Library", exact: true }).first().click();
  10 |   await expect(page.locator("#local-files")).toBeAttached();
  11 | }
  12 | 
  13 | test("imported AAC remains playable offline after a full reload", async ({ page, context }) => {
  14 |   await page.addInitScript(() => {
  15 |     localStorage.setItem("turkify:locale:v1", "en");
  16 |   });
  17 |   await page.goto("/pwa");
  18 |   await openLibrary(page);
  19 | 
  20 |   await page.locator("#local-files").setInputFiles({
  21 |     name: "received.m4a",
  22 |     mimeType: "audio/mp4",
  23 |     buffer: TINY_M4A,
  24 |   });
  25 |   await expect(page.getByText("received", { exact: true })).toBeVisible();
  26 |   await expect(page.getByRole("button", { name: /^Download/ })).toHaveCount(0);
  27 | 
  28 |   await page.reload();
  29 |   await openLibrary(page);
  30 |   await expect(page.getByText("received", { exact: true })).toBeVisible();
  31 |   await context.setOffline(true);
  32 |   await page.getByRole("button", { name: "Play received" }).click();
  33 |   await expect(page.getByRole("region", { name: "Player" })).toContainText("received");
  34 | });
  35 | 
  36 | test("installed PWA shell reopens while the browser is offline", async ({ page, context }) => {
  37 |   await page.goto("/pwa");
  38 |   await page.evaluate(async () => {
  39 |     await navigator.serviceWorker.ready;
  40 |   });
  41 |   await page.reload();
  42 |   await expect(page.getByRole("main")).toBeVisible();
  43 | 
  44 |   await context.setOffline(true);
  45 |   await page.reload();
  46 |   await expect(page.getByRole("main")).toBeVisible();
  47 | });
  48 | 
  49 | test("PWA hides computer-transfer and download-only settings", async ({ page }) => {
  50 |   await page.addInitScript(() => {
  51 |     localStorage.setItem("turkify:locale:v1", "en");
  52 |   });
  53 |   await page.goto("/pwa");
  54 | 
  55 |   await page.getByRole("button", { name: "Search", exact: true }).first().click();
  56 |   await expect(page.getByText(/Download button saves it to your library/)).toHaveCount(0);
  57 | 
  58 |   await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  59 |   await expect(page.getByRole("heading", { name: "Audio format" })).toHaveCount(0);
  60 |   await expect(page.getByRole("heading", { name: "Devices" })).toHaveCount(0);
  61 | });
  62 | 
  63 | test("PWA opens an online result in a visible YouTube player", async ({ page }) => {
  64 |   await page.addInitScript(() => {
  65 |     localStorage.setItem("turkify:locale:v1", "en");
  66 |   });
  67 |   await page.route("**/api/search?*", async (route) => {
  68 |     await route.fulfill({
  69 |       contentType: "application/json",
  70 |       body: JSON.stringify({
  71 |         source: "youtube",
  72 |         query: "example",
  73 |         results: [{
  74 |           id: "youtube-dQw4w9WgXcQ",
  75 |           source: "youtube",
  76 |           videoId: "dQw4w9WgXcQ",
  77 |           externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  78 |           title: "Example song",
  79 |           artist: "Example artist",
  80 |           album: "YouTube",
  81 |           duration: 212,
  82 |           cover: "/covers/demo-01.svg",
  83 |         }],
  84 |       }),
  85 |     });
  86 |   });
  87 |   await page.goto("/pwa");
  88 |   await page.getByRole("button", { name: "Search", exact: true }).first().click();
  89 |   const search = page.getByRole("combobox", { name: "Search songs or artists" });
  90 |   await search.fill("example");
  91 |   await search.press("Enter");
  92 | 
  93 |   await page.getByRole("button", { name: "Play Example song" }).click();
  94 |   await expect(page.getByTitle("Example song — YouTube")).toBeVisible();
> 95 |   await expect(page.getByText("Tap a row to open it in the visible YouTube player.")).toBeVisible();
     |                                                                                       ^ Error: expect(locator).toBeVisible() failed
  96 | });
  97 | 
```