# Turkify for Android

The phone runs its own Turkify. Install the APK once and it searches, downloads, keeps a library and plays offline, all on its own. No Termux, no pip, no FFmpeg, no server to babysit. The app asks for one permission: internet.

## Install

Copy `Turkify-Android-arm64-v14.apk` from `dist` to the phone (USB, Bluetooth, whatever is at hand) and tap it. Android asks once about installing from that source. Allow it. That is the whole setup.

The APK is built for arm64 phones and needs Android 8.0 or newer. Installing a newer version on top of an older one keeps every download, like and playlist. Only "Clear data" or uninstall wipes the library.

## What works

Search and download YouTube music as AAC/M4A, with Spotify metadata matched through a bounded YouTube search. Library, likes and playlists survive restarts. Downloaded tracks play offline.

Device transfer is the bigger one. The phone can pull a whole library from a computer over the network: audio in whatever format the computer keeps (mp3, m4a, opus, flac, ogg, wav, no picking), the cover art for each track, the likes and the playlists. Pulling also relabels every copied file with the computer's own record, so a like on the computer is a like on the phone. It is a one-way pull. The computer never receives anything back.

Downloads and the library live in the app's private storage. Other apps cannot read them.

## Connect to the computer

1. Start LAN mode on the computer (`Lan.bat` on Windows). It prints a pairing URL like `http://192.168.1.29:3400/api/server/pair?token=...`.
2. On the phone: Settings, Devices, Add device, paste that URL once.
3. Tap **Copy the music here**. Missing tracks download in the background with live progress. After that they play with the computer switched off.

At home that is all. Away from home, put Tailscale on both devices, sign into the same account, and use the computer's Tailscale address (`100.x.x.x`) in the pairing URL. Everything else is the same.

## Security

The phone runs no server. Nothing on it accepts connections, so there is nothing on it to break into. The pairing key sits in the app's private storage and travels only to the device it belongs to, as a cookie, with redirects turned off so it cannot be bounced elsewhere.

The app refuses to send the key over plain http to a public address. That is the Starbucks rule: on café Wi-Fi the ways home are https or Tailscale's 100.x addresses, and Tailscale traffic is WireGuard-encrypted before it leaves the phone. Home-LAN addresses (192.168.x.x and friends) may use http, because that network is yours. Any other http target asks for confirmation first.

On the computer side the pairing key gates everything. An unpaired device gets nothing, not the page, not the API.

## Status (honest)

v25-v35 (2026-09-13) batch: a full-screen now-playing view (mini-bar tap opens it, chevron/Escape/swipe-down closes it, and a drag can no longer freeze mid-way), an independent in-sheet track menu (download, add-to-playlist, remove — no like row, the title-row heart stays), a three-row mini playbar (tappable cover + marquee title + artist, full-width controls, seek row moved into the freed space) on a translucent blurred background, the like colour unified to the app's pink (#FF6B81), the output device shown in blue when audio plays over Bluetooth/wired/USB, marquee titles on the desktop player bar too (25 px/s vs the phone's 35), and no trash in the liked list — library deletions now confirm first.

v23 (2026-09-13) makes Opus the fresh-install download format and gives the phone a real Opus path: the native downloader now pulls YouTube's WebM/Opus streams directly (no transcode, same as AAC before), the pairing format gate accepts Opus, and AAC stays available in Settings for anyone who prefers it. The Slowed + Reverb preset now carries 20% reverb instead of 30% across every platform, and the mobile playlist play/pause button no longer darkens the cover art behind it.

v14 (2026-09-13) gives Android a real native MediaSession and AudioFocus owner. Headset and lock-screen play/pause/previous/next commands now travel from Android to the web player, and the foreground notification carries the native media session token. When reverb, bass and EQ return to neutral, playback leaves the permanent Web Audio processing graph and switches back to a direct audio element, reducing unnecessary processing and a known crackle risk. API/settings/history pull failures are no longer swallowed, already-completed transfer jobs are adopted after reopening the page, and download progress IDs have a fallback for Android WebViews where `crypto.randomUUID()` is missing (the liked-track click failure seen with Merry-Go-Round). The release was built, signed and checked locally; headset, lock-screen and crackle behaviour still need confirmation on a physical phone.

v12 (2026-09-13) carries listening history across: a transfer merges the main device's plays idempotently (higher count and later timestamp win, repeats never inflate), so Most played lands ready on the phone.

v11 (2026-09-13) finishes "ready out of the box": the computer can share keys + audio settings for transfer (Settings, Share for transfer - memory-only, 30 minutes), and the phone fills its blanks on the next pull without overwriting anything set. Background playback gets a foreground service with a status notification (process no longer throttles into crackle when the screen goes off).

v10 (2026-09-13) fixes the cleartext confirmation looping back onto itself - the green button now starts the transfer instead of reopening the dialog.

v9 (2026-09-13) connects three phone settings that answered 501 before: Spotify/YouTube key verification now runs natively (Verify & Save works, keys show Connected and keyed search uses them), and format migration runs natively for AAC (existing tracks re-download as M4A with likes/lists intact; opus is refused with the AAC-only message since the phone downloader emits M4A only). The cleartext transfer warning is now an in-app dialog instead of the native popup. Transfer removals have a clear owner: the main device's hidden tracks are neither copied nor shown, stale pre-v6 entries drop out.

v8 (2026-09-13) fixes the transfer sync that left lists, likes and covers behind: the phone library file is now read correctly (likes/lists no longer wiped per transfer), "done" is published only after the library merge (so the UI adopts the merged lists instead of the pre-merge file), the disk list refreshes on transfer-done (counts and covers land together), file-name compare is case-consistent, names containing ".." copy instead of failing, and one broken record can no longer silently kill the whole merge - leftover sync trouble shows as a warning under the transfer result.

v7 (2026-09-13) evicts the stale "removed" records the pre-v6 merge baked into the library file - the ones that made 10 pulled tracks invisible (650 pulled, 640 shown). Removals now also self-clean on every transfer: a removal id whose file sits in Musics is stale by definition, since a real removal deletes the file. Expect rough edges, report them.

| | |
|---|---|
| File | `dist/Turkify-Android-arm64-v1.apk` |
| SHA-256 | `E32175B09248D908E5184218C84F2AD0A8CCC0C6FC07F19F600F0639FE5A59E7` |
| Size | 30.430.849 bytes (~30 MB) |
| Package | `com.cany38.turkify`, version 1.0.0 (versionCode 41) |
| Signing | Private keystore in `app/.signing/` (never commit or share it) |

Older builds live in `_superseded-packages/`.

## Privacy

A clean install starts empty: no music, no likes, no API keys. Search and downloads talk to third-party services, so fetch only what you hold rights to. Downloading over mobile data eats quota. Wi-Fi is the sensible default.

The phone plays every format and its own downloader writes AAC/M4A or Opus (native WebM/Opus streams, no transcode). Opus is the default on a fresh install; AAC stays one tap away in Settings.

## For developers

`app` holds the Capacitor shell and the native Android project (`android`). The React UI is shared with the desktop builds; `/api/*` calls land in `TurkifyPlugin.java`, which routes them to storage, to the embedded Python downloader (Chaquopy + yt-dlp), or to the transfer engine.

The transfer pieces: `TurkifyTransfer.java` does the pull, the covers, the library merge and the cleartext policy, all in one place. `TurkifyDeviceStore.java` keeps the paired devices. `TurkifyStorage.java` owns tracks, metadata and the library file.

Build: `npm run mobile:build`, `npx cap sync android`, then `gradlew.bat assembleRelease` inside `android/` with `JAVA_HOME` and `ANDROID_HOME` pointed at `app/.toolchains/`.

Wanted next: real download cancellation, embedded artwork, and physical-device verification of the Opus download path and the V14 media controls/audio path.
