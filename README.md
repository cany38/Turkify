# Turkify for iPhone

The recommended iPhone version is now the **Safari PWA**. It installs from a normal HTTPS website with **Add to Home Screen**: no App Store, Apple developer account, IPA, Sideloadly, or seven-day resigning.

## What the PWA can do

- Search Spotify and YouTube from the phone through the hosted Turkify server.
- Play YouTube results in an official, visible YouTube embed. Spotify rows are matched to YouTube for playback.
- Receive AAC/M4A and the other supported audio formats from Windows through iCloud Drive, LocalSend, Files, email, or another sharing app.
- Import a whole library from a computer running Turkify (Windows, Windows Beta, macOS, Linux): songs, covers, likes, playlists, API keys, EQ and listening history.
- Store imported audio in the iPhone browser's IndexedDB and play it offline.
- Keep likes, playlists, removals, language, and listening data in local browser storage.
- Open its app shell without a network connection after it has been installed and loaded once.

It deliberately **cannot download catalog audio from Spotify or YouTube**. Download buttons are hidden in PWA mode and `/api/download*` is rejected locally with HTTP 501.

## Host the PWA

The PWA itself is independent of your computer after deployment, but online search and Spotify-to-YouTube matching need the hosted Next.js server routes. Hosting is opt-in through `TURKIFY_PWA_HOSTS`: a comma-separated, case-insensitive list of bare public host names. Empty or missing env leaves hosting disabled; no listener is opened by `server/start.mjs` without at least one host.

- `TURKIFY_PWA_HOSTS` — required public host list, for example `turkify.example`.
- `PORT` — server port; the verification smoke uses `3410`.
- `HOSTNAME` — bind address; the smoke uses `127.0.0.1`.

Hosting mode disables all local/LAN fallbacks, including requests that arrive on loopback. `/` redirects to `/pwa` with 307. Only the shell, static assets, `/api/search` and `/api/suggest` GET, and `/api/pwa/resolve` POST remain available. Every other API route returns 404, including downloads, media writes, device transfer, codec migration and server administration.

The server does **not** need a YouTube API key. Search and matching use the keyless road first. A backup key may stay on the user's phone and travel only in the request header; hosting mode never reads `YOUTUBE_API_KEY` from the server environment. Do not put secrets in `public/`, commit `.env.local`, or bake them into the client bundle.

Use an HTTPS reverse proxy before opening the PWA to users: Safari requires HTTPS for installation. An open search proxy can be rate-limited or blocked by YouTube, so choose the hosting location and access policy deliberately. Nothing has been published by this build.

## Run locally

Requirements: Node.js 26.12.1 and the existing dependency tree. No new npm dependency is required. From `app/`:

```text
npm run dev
```

Open `http://127.0.0.1:3404/pwa` in a desktop browser. `npm run test:unit`, `npm run typecheck`, `npm run lint`, and `npm run build` are the available verification commands. Run Playwright with `TURKIFY_TEST_PORT=3410 npm test -- tests/pwa.spec.ts`.

## Install from Safari

1. Open the deployed `/pwa` URL in **Safari** on the iPhone.
2. Tap **Share**.
3. Tap **Add to Home Screen** and enable **Open as Web App** if iOS shows that choice.
4. Open Turkify from its new Home Screen icon once while online so the offline shell is cached.

No Apple ID signing step is involved.

## Move a library from a computer

The computer packages have **Settings → Devices → Send to iPhone**. It downloads one `Turkify-iPhone-YYYY-MM-DD.tar` file holding the songs, covers, track details, likes, playlists, API keys, EQ/remix settings and listening history.

1. On the computer, click **Download transfer file** and wait for the download to finish.
2. Send the file to the iPhone with AirDrop, iCloud Drive or another file route and save it in **Files**.
3. In the PWA, open **Settings → Devices → Import from computer** and pick the file.

Songs keep the computer's library ids, so likes and playlists point at the same tracks. The merge only adds: nothing already on the phone is removed, and API keys or settings already set on the phone are not overwritten. Picking the same file again updates songs in place, and an import that stopped halfway continues.

The file holds the API keys in plain text. Do not share it, and delete it after importing. Songs larger than 200 MB are left out on the computer side.

## Put AAC music on the phone

1. Move the `.m4a` or `.aac` file from Windows to the iPhone with iCloud Drive, LocalSend, OneDrive/Google Drive/Dropbox, email, or another file-sharing route. AirDrop is not required and does not work from Windows.
2. Save the file in the **Files** app if the transfer route did not already do that.
3. In Turkify, open **Your Library** and tap **Choose audio files**.
4. Select one or more files. Turkify copies their bytes into its own IndexedDB storage.
5. After the track appears, it can play with the computer and internet both switched off.

The current PWA accepts MP3, M4A, AAC, Opus, OGG, WebM, WAV, and FLAC. Each imported file is capped at 200 MiB.

## Do files survive a phone restart?

Yes under normal conditions. IndexedDB is persistent storage, not RAM, so switching the phone off and on, closing the PWA, or refreshing the page does not delete imported music. Turkify also calls `navigator.storage.persist()` when the PWA starts.

It is not an absolute backup guarantee: iOS may remove website data under severe storage pressure, and the user can delete it by clearing Safari website data or deleting the web app and its data. Keep the original AAC files elsewhere. A future export/backup feature would be the proper second copy.

## Current limitations

- Automatic paired-device pull is not available in the PWA: Safari blocks an HTTPS page from calling the computer's plain-http LAN address. The library moves as a file instead (see "Move a library from a computer").
- Online YouTube playback is foreground-oriented. Lock-screen/background continuation for the visible embed is not promised.
- Imported local AAC uses the normal HTML audio player. Lock-screen/background behavior still needs a real-iPhone test.
- The service worker caches the app shell and same-origin static assets, never `/api/*` responses or music catalog data.
- Clearing Safari data, deleting the PWA's data, or iOS storage eviction can remove local browser music.

## Validation completed on Windows

- TypeScript typecheck: passed.
- ESLint: 0 errors; 23 warnings remain.
- Node unit: 51/51 passed, including hosted proxy rules, service-worker versioning and computer transfer imports.
- Playwright unit on `127.0.0.1:3410`: 219/219 passed; every non-local URL was stubbed, with 0 external network calls.
- Next.js production build: passed; `/pwa` is statically generated and `/api/pwa/resolve` is present.
- Standalone hosted smoke: public host `/pwa`, 307 root redirect, no-cache SW, manifest, API allowlist, all other API GET/POST 404, and port 3410 released afterward.
- Service worker update: two real builds changed the application-input cache name; old PWA caches were removed while IndexedDB and localStorage survived, with AAC playback still working offline.
- Computer side of the transfer: archive unit tests pass on the Windows, Windows Beta, macOS and Linux packages; the file itself has not yet been imported on a real iPhone.

These checks prove browser behavior, not iPhone hardware behavior.

## First iPhone checklist

1. Install from the deployed HTTPS `/pwa` URL.
2. Import a real AAC/M4A through Files, restart the phone, and confirm it is still listed.
3. Switch on Airplane Mode and play the imported track from start to finish.
4. Lock the screen during local playback and record whether audio and media controls continue.
5. Search and play a YouTube result while online; confirm the visible embed opens.
6. Play a Spotify result and confirm it resolves to a sensible YouTube match.
7. Confirm there is no download button anywhere in the PWA.
8. Test low-storage behavior only with backed-up sample files.

## Optional Capacitor iOS shell

`app/ios/` still contains the earlier native Capacitor package. It supports native device pairing, computer-assisted streaming, transfer, an `AVAudioSession`, and lock-screen command integration, but it must be compiled on macOS and sideloaded. Its Swift files have not yet been compiled or tested on an iPhone.

Build it with `npm run mobile:sync`, open `app/ios/App/App.xcodeproj` on a Mac, or use `.github/workflows/ios-build.yml` to produce an unsigned IPA. This route is optional; it is no longer required for the normal PWA installation.

## Developer map

- `app/src/app/pwa/page.tsx` — dedicated PWA entry point.
- `app/src/components/pwa-runtime.tsx` — installs the local fetch adapter and requests persistent storage before rendering the app.
- `app/src/lib/pwa-audio-store.ts` — IndexedDB audio repository.
- `app/src/lib/pwa-local-api.ts` — local `/api/library`, `/api/media/*` and `/api/device-keys` compatibility layer; rejects downloads and automatic transfer.
- `app/src/lib/pwa-transfer-import.ts` — reads a computer's transfer tar, stores songs and covers, merges likes and playlists, leaves keys and settings for the app's adoption pass.
- `app/src/components/pwa-transfer-import.tsx` — Settings → Devices import screen in the PWA.
- `app/src/components/pwa-youtube-player.tsx` — visible official YouTube embed.
- `app/src/app/api/pwa/resolve/route.ts` — Spotify metadata to validated YouTube video ID matching.
- `app/public/sw.js` — offline app-shell service worker; API responses are bypassed.
- `app/tests/pwa*.spec.*` — unit and browser regression tests.

The PWA reuses `TurkifyApp` through `runtime="pwa"`. The normal desktop route and the Capacitor iOS runtime remain separate, so their existing storage and native bridge behavior are preserved.
