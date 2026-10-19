# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: pwa.spec.ts >> PWA hides computer-transfer and download-only settings
- Location: tests\pwa.spec.ts:49:5

# Error details

```
Error: expect(locator).toHaveCount(expected) failed

Locator:  getByRole('heading', { name: 'Devices' })
Expected: 0
Received: 1
Timeout:  5000ms

Call log:
  - Expect "toHaveCount" getByRole('heading', { name: 'Devices' }) with timeout 5000ms
  - waiting for getByRole('heading', { name: 'Devices' })
    14 × locator resolved to 1 element
       - unexpected value "1"

```

# Page snapshot

```yaml
- generic [ref=e1]:
  - generic [ref=e2]:
    - navigation "Main navigation" [ref=e3]:
      - paragraph [ref=e4]:
        - generic [ref=e6]: Turkify
      - list [ref=e7]:
        - listitem [ref=e8]:
          - button "Home" [ref=e9]
        - listitem [ref=e15]:
          - button "Search" [ref=e16]
        - listitem [ref=e21]:
          - button "Your Library" [ref=e22]:
            - generic [aria-hidden] [ref=e27]: "0"
        - listitem [ref=e28]:
          - button "Settings" [active] [ref=e29]
      - generic [ref=e35]:
        - heading "Playlists" [level=2] [ref=e36]
        - paragraph [ref=e37]: No playlists yet. Create one from your library.
    - main [ref=e39]:
      - generic [ref=e40]:
        - region [ref=e41]:
          - heading "Settings" [level=1] [ref=e42]
          - heading "Language" [level=2] [ref=e43]
          - paragraph [ref=e44]: Choose the app language here. Your choice is stored on this device.
          - group "Language" [ref=e46]:
            - button "Turkish" [ref=e47]: TR
            - button "Azerbaijani" [ref=e48]: AZ
            - button "English" [pressed] [ref=e49]: EN
        - region [ref=e50]:
          - generic [ref=e51]:
            - heading "Equalizer" [level=2] [ref=e59]
            - generic [ref=e60]: Flat
          - paragraph [ref=e61]: Pulling a band down cuts it, pushing it up boosts it. The setting is stored on this device and applies to every song.
          - generic [ref=e62]:
            - group "Presets" [ref=e63]:
              - button "Flat" [pressed] [ref=e64]
              - button "Bass Boost" [ref=e65]
              - button "Vocal" [ref=e66]
              - button "Pastel Ghost" [ref=e67]
              - button "Treble" [ref=e68]
            - generic [ref=e69]:
              - generic [aria-hidden] [ref=e70]:
                - generic [ref=e71]: "+20"
                - generic [ref=e72]: "0"
                - generic [ref=e73]: "-20"
              - generic [ref=e74]:
                - generic [ref=e75]:
                  - slider "60 Hz band" [ref=e76]
                  - slider "170 Hz band" [ref=e79]
                  - slider "310 Hz band" [ref=e82]
                  - slider "600 Hz band" [ref=e85]
                  - slider "1000 Hz band" [ref=e88]
                  - slider "3000 Hz band" [ref=e91]
                  - slider "6000 Hz band" [ref=e94]
                  - slider "12000 Hz band" [ref=e97]
                - generic [aria-hidden] [ref=e100]:
                  - generic [ref=e101]: "60"
                  - generic [ref=e102]: "170"
                  - generic [ref=e103]: "310"
                  - generic [ref=e104]: "600"
                  - generic [ref=e105]: 1K
                  - generic [ref=e106]: 3K
                  - generic [ref=e107]: 6K
                  - generic [ref=e108]: 12K
            - button "Flatten" [disabled] [ref=e110]
        - region [ref=e111]:
          - heading "Service connections" [level=2] [ref=e112]
          - paragraph [ref=e113]: Your saved YouTube API key. It lives only in this browser. Removing it stops YouTube search and you will have to enter the key again; nothing is deleted from your Google account.
          - list [ref=e114]:
            - listitem [ref=e115]:
              - generic [ref=e116]:
                - generic [ref=e117]: YouTube
                - generic [ref=e118]: Not connected
              - button "Remove" [disabled] [ref=e119]
        - generic [ref=e120]:
          - heading "Import playlists from Spotify" [level=2] [ref=e121]
          - paragraph [ref=e122]: Paste a public playlist link, the name, cover and all tracks are saved to Turkify. No login needed, audio files are not downloaded automatically, download them per row later.
          - generic [ref=e123]: Playlist link (must be public)
          - textbox "Playlist link (must be public)" [ref=e124]:
            - /placeholder: https://open.spotify.com/playlist/...
          - button "Import playlist" [disabled] [ref=e126]
          - paragraph [ref=e127]: Private lists cannot be imported. Make the list public on Spotify, then paste the link.
          - paragraph [ref=e128]: Re-importing the same Spotify list updates it instead of duplicating.
        - generic [ref=e129]:
          - heading "Import playlists from YouTube" [level=2] [ref=e130]
          - paragraph [ref=e131]: Paste a public YouTube / YouTube Music playlist link, the name, cover and all tracks are saved to Turkify. No login needed, audio files are not downloaded automatically, download them per row later.
          - generic [ref=e132]: Playlist link (must be public)
          - textbox "Playlist link (must be public)" [ref=e133]:
            - /placeholder: https://www.youtube.com/playlist?list=...
          - button "Import playlist" [disabled] [ref=e135]
          - paragraph [ref=e136]: Private lists cannot be imported. Make the list public on YouTube, then paste the link.
          - paragraph [ref=e137]: Re-importing the same YouTube list updates it instead of duplicating.
        - region [ref=e138]:
          - heading "Devices" [level=2] [ref=e139]
          - generic [ref=e140]:
            - heading "Import from computer" [level=3] [ref=e141]
            - paragraph [ref=e142]: Bring songs, covers, likes, playlists and API keys from Turkify on your computer to this phone.
            - paragraph [ref=e143]: On the computer, use Settings → Devices → Send to iPhone to download the file, send it to the phone with AirDrop or iCloud Drive and save it in Files. Then pick that file here.
            - button [aria-hidden] [ref=e144]
            - button "Choose transfer file" [ref=e145]
    - region "Player" [ref=e146]:
      - generic [ref=e147]:
        - paragraph [ref=e149]: Pick a song to play
        - generic [ref=e150]:
          - generic [ref=e151]:
            - button "Remix settings" [ref=e152]
            - button "Shuffle is off; shuffle the playlist" [ref=e156]
            - button "Previous track" [disabled] [ref=e163]
            - button "No track to play" [disabled] [ref=e167]
            - button "Next track" [disabled] [ref=e170]
            - button "Repeat is off; turn on playlist repeat" [ref=e174]
            - button "Song options" [disabled] [ref=e181]
          - generic [ref=e186]:
            - generic [ref=e187]: "--:--"
            - generic [ref=e188]: Track position
            - slider "Track position" [disabled] [ref=e189]: "0"
            - generic [ref=e190]: "--:--"
        - generic [ref=e191]:
          - button "Mute" [ref=e192]
          - generic [ref=e196]: Volume
          - slider "Volume" [ref=e197]: "90"
  - alert [ref=e198]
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
> 60 |   await expect(page.getByRole("heading", { name: "Devices" })).toHaveCount(0);
     |                                                                ^ Error: expect(locator).toHaveCount(expected) failed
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
  95 |   await expect(page.getByText("Tap a row to open it in the visible YouTube player.")).toBeVisible();
  96 | });
  97 | 
```