# Turkify for Android

The phone runs its own Turkify. Install the APK once and it searches, downloads, keeps a library and plays offline, all on its own. No Termux, no pip, no FFmpeg, no server to babysit. The app asks for one permission: internet.

## Install

Copy `Turkify-Android-arm64-v14.apk` from `dist` to the phone (USB, Bluetooth, whatever is at hand) and tap it. Android asks once about installing from that source. Allow it. That is the whole setup.

The APK is built for arm64 phones and needs Android 8.0 or newer. Installing a newer version on top of an older one keeps every download, like and playlist. Only "Clear data" or uninstall wipes the library.

## What works

Search and download YouTube music as AAC/M4A, with Spotify metadata matched through a bounded YouTube search. Library, likes and playlists survive restarts. Downloaded tracks play offline.

Device transfer is the bigger one. The phone can pull a whole library from another device over the network: audio in whatever format that device keeps (mp3, m4a, opus, flac, ogg, wav, no picking), the cover art for each track, the likes and the playlists. Pulling also relabels every copied file with the source's own record, so a like there is a like here. It is a one-way pull. The source never receives anything back.

Since v1.1.34 the source can be another phone, not only a computer. The giving phone turns on **Settings, Give from this phone**, which opens a small read-only server over its own Musics folder and shows one address to paste into the other phone. Both phones must be on the same Wi-Fi - one of them hosting a hotspot counts - or on the same Tailscale network.

Downloads and the library live in the app's private storage. Other apps cannot read them.

## Connect to the computer

1. Start LAN mode on the computer (`Lan.bat` on Windows). It prints a pairing URL like `http://192.168.1.29:3400/api/server/pair?token=...`.
2. On the phone: Settings, Devices, Add device, paste that URL once.
3. Tap **Copy the music here**. Missing tracks download in the background with live progress. After that they play with the computer switched off.

At home that is all. Away from home, put Tailscale on both devices, sign into the same account, and use the computer's Tailscale address (`100.x.x.x`) in the pairing URL. Everything else is the same.

## Connect two phones

1. On the phone that gives: Settings, **Give from this phone**, Start sharing. It shows an address like `http://192.168.1.29:3401/?token=...`.
2. On the phone that receives: Settings, Devices, Add device, paste that address.
3. Tap **Copy the music here**, exactly as with a computer.

The giving phone keeps a notification up while sharing is on; it can be locked and the copy continues. Turn sharing off when you are done - the switch and the notification are the only two places it can be on, and either one ends it.

The address carries the pairing key, so hand it only to a phone you mean to give your library to. The key is generated once per install and can be revoked by clearing the app's data.

## Security

The phone accepts no connections until you switch sharing on, and none again once you switch it off. While it is on, the server is read-only (there is no endpoint that writes), it serves the Musics folder and nothing else, it requires the pairing key on every route except a bare reachability probe, and it drops any peer whose address is not loopback, a home-LAN range or Tailscale's `100.64.0.0/10` - before reading a single header. On café Wi-Fi the socket is open and every stranger on that network is refused.

The pairing key sits in the app's private storage and travels only to the device it belongs to, as a cookie, with redirects turned off so it cannot be bounced elsewhere.

The app refuses to send the key over plain http to a public address. That is the Starbucks rule: on café Wi-Fi the ways home are https or Tailscale's 100.x addresses, and Tailscale traffic is WireGuard-encrypted before it leaves the phone. Home-LAN addresses (192.168.x.x and friends) may use http, because that network is yours. Any other http target asks for confirmation first.

On the computer side the pairing key gates everything. An unpaired device gets nothing, not the page, not the API.

## Status (honest)

v1.1.45 (2026-09-17) hardens the flag that tells the two settings bundles apart. It was matched as a substring, so a query like `?notpulled=1` would have been read as a request for the received bundle. It is parsed properly now, with tests for the cases a substring match got wrong. Phone to phone is checked end to end on both sides: the giving phone serves its own offer and falls back to what it received; the receiving phone pulls songs, covers, records, likes, playlists, keys, per-song remix profiles and play counts, and its page re-reads all of them without a restart. Both phones need this version - an older one on either end still has the two bundles sharing a slot.

v1.1.44 (2026-09-17) stops a device's own settings from burying the ones a transfer brought it. One slot held two different things: what this device offers to others, and what another device gave it. Every open page stages its own snapshot every twenty minutes, so on a phone that staging overwrote the received bundle on disk, and on a computer it shadowed it in memory - either way the keys, the per-song remix profiles and the play counts that arrived were never adopted, while likes and playlists (which travel by a different route) came through perfectly. The two are separate slots now, and a device's own page asks for the received one by name. What a paired device pulling from here sees is unchanged: this device's own offer, falling back to what it received, so a bundle can still be passed along.

v1.1.43 (2026-09-17) applies the per-song remix profiles and the play counts a transfer carries. They were always in the bundle and always written to disk; only iPhone ever did anything with them, so on Android and on a computer a song arrived at its normal speed and Most Played started empty. Both are adopted now, on the same terms as everything else: a profile the source has wins for a song this device has not re-tuned itself, and play counts merge by the higher count and the later timestamp, so pulling twice never inflates them.

v1.1.42 (2026-09-17) makes a transfer bring the library, not just the music. Likes, playlists, saved stream entries, hidden songs, the API keys and the audio settings all came across when a phone pulled, because the Android puller had always done it - and none of it came the other way, because the desktop puller only ever copied audio. Pulling from a phone to a computer therefore produced songs with no likes, no lists and no keys. The desktop now merges the same way the phone does: a union, this device's own entries first and untouched, the source's joining them; lists match by id or name; hidden songs are the source's call for its own tracks. Songs that were already here take the source's permanent id so its likes name the same song, and this device's own likes move with them in the same write. The page re-reads the library afterwards - without that its next save would have pushed the pre-merge state back over the merge.

v1.1.41 (2026-09-17) opens every page at its top. The window is the scroller and it kept the offset of the page you left, so scrolling down the library and then tapping a playlist dropped you into the middle of its track list. Scrolling inside a page is untouched: filtering a list, switching the home tab and the library growing during a transfer all leave your position where you put it.

v1.1.40 (2026-09-17) stops an interrupted transfer leaving a song without its picture. Fetching a cover treated "the source has no such image" and "the connection died mid-image" as the same thing, so a drop while the last song's art was in flight wrote a record saying the song has no cover and published it anyway. The record looked finished, so a re-run skipped the file and the art never came back. A cover that cannot be fetched now fails its whole track: the audio is dropped and the next run fetches both together, while a genuine 404 still lets the song through without art. A re-run also repairs songs left pictureless by earlier versions, without touching the id that likes and playlists key on - and that id is now written to disk before the remap that depends on it, not after.

v1.1.39 (2026-09-17) makes a transfer notice when the other device has gone. A phone that left Wi-Fi at song 37 of 724 used to leave the run working through the remaining 687 one by one, each waiting out its own timeout, with the screen saying "copying" and the count standing still. A failed copy now asks whether the source still answers at all: if it does not, the run stops at once and says so; if it does, five failures in a row end it instead. A single unreadable track still never ends a long run. Failures are also shown while the copy is going, not only in the final summary.

v1.1.38 (2026-09-17) makes a transfer arrive song by song, and makes pulling *from* a phone produce a library rather than a pile of files. Each track is now published only once its audio, cover and record are all in place, so watching a long copy shows finished songs appearing one at a time instead of nothing until the end. The desktop side used to copy audio and drop every field around it - which was invisible between two computers, because a computer names a file from its title, and ruinous from a phone, which names files by id: the first real 724-song phone transfer landed as 724 hex file names with no artist and no art. Titles, artists, albums, covers and the source's permanent ids now come across. A run that is cancelled or killed leaves only `.part-` files, which the library never reads and the next run sweeps away.

Still missing on the desktop side: likes and playlists are not merged from the source. The ids now line up for it, but the merge itself is not written.

v1.1.37 (2026-09-16) stops list buttons riding over the top bar. A row's heart, plus and bin sit at z-20 so they stay clickable above the row's full-size play overlay - and the header was z-20 too. At an equal z-index the later element in the document wins, so scrolling dragged those buttons straight across the Turkify logo. The header is now z-30, the level the bottom nav and the player bar already use.

v1.1.36 (2026-09-16) fixes the player bar's ⋯ menu. It was centred on the dots button, which sits at the end of the control row, so half the panel hung off the right of the screen - taking the playlist names, the tick that marks a song already in a list and the "removed from list" notice with it. The panel now grows leftwards from the button and its rows carry labels, like the full-screen player's menu. Nothing changed about what the menu does: tapping a playlist has always added the song, or removed it when it was already there.

v1.1.35 (2026-09-16) empties the shipped catalog. A fresh install used to open on ten rows - Ben Böyleyim, Rondo Alla Turca, Clair de Lune and friends - whose audio was never in the package, so tapping any of them only produced "no playable audio". The library now starts empty and holds whatever the Musics folder actually has. The ten geometric cover SVGs stay: they are the fallback art for downloaded tracks that arrive without their own.

v1.1.34 (2026-09-16) gives the phone the half of transfer it never had: it can now be the source. A switch in Settings opens a read-only HTTP server over the phone's Musics folder serving the same four endpoints a computer serves, so the receiving phone pulls with the code it already had - tracks, covers, likes, playlists, settings and history all come across exactly as from a computer. The giving phone holds a foreground notification, a wake lock and a Wi-Fi lock while it serves. Built, signed and unit-tested locally; the actual two-phone copy has not been run on hardware yet.

v25-v35 (2026-09-13) batch: a full-screen now-playing view (mini-bar tap opens it, chevron/Escape/swipe-down closes it, and a drag can no longer freeze mid-way), an independent in-sheet track menu (download, add-to-playlist, remove — no like row, the title-row heart stays), a three-row mini playbar (tappable cover + marquee title + artist, full-width controls, seek row moved into the freed space) on a translucent blurred background, the like colour unified to the app's pink (#FF6B81), the output device shown in blue when audio plays over Bluetooth/wired/USB, marquee titles on the desktop player bar too (25 px/s vs the phone's 35), and no trash in the liked list — library deletions now confirm first.

v23 (2026-09-13) makes Opus the fresh-install download format and gives the phone a real Opus path: the native downloader now pulls YouTube's WebM/Opus streams directly (no transcode, same as AAC before), the pairing format gate accepts Opus, and AAC stays available in Settings for anyone who prefers it. The Slowed + Reverb preset now carries 20% reverb instead of 30% across every platform, and the mobile playlist play/pause button no longer darkens the cover art behind it.

v14 (2026-09-13) gives Android a real native MediaSession and AudioFocus owner. Headset and lock-screen play/pause/previous/next commands now travel from Android to the web player, and the foreground notification carries the native media session token. When reverb, bass and EQ return to neutral, playback leaves the permanent Web Audio processing graph and switches back to a direct audio element, reducing unnecessary processing and a known crackle risk. API/settings/history pull failures are no longer swallowed, already-completed transfer jobs are adopted after reopening the page, and download progress IDs have a fallback for Android WebViews where `crypto.randomUUID()` is missing (the liked-track click failure seen with Merry-Go-Round). The release was built, signed and checked locally; headset, lock-screen and crackle behaviour still need confirmation on a physical phone.

v12 (2026-09-13) carries listening history across: a transfer merges the main device's plays idempotently (higher count and later timestamp win, repeats never inflate), so Most played lands ready on the phone.

v11 (2026-09-13) finishes "ready out of the box": the computer can share keys + audio settings for transfer (Settings, Share for transfer - memory-only, 30 minutes), and the phone fills its blanks on the next pull without overwriting anything set. Background playback gets a foreground service with a status notification (process no longer throttles into crackle when the screen goes off).

v10 (2026-09-13) fixes the cleartext confirmation looping back onto itself - the green button now starts the transfer instead of reopening the dialog.

v9 (2026-09-13) connects three phone settings that answered 501 before: YouTube key verification now runs natively (Verify & Save works, keys show Connected and keyed search uses them), and format migration runs natively for AAC (existing tracks re-download as M4A with likes/lists intact; opus is refused with the AAC-only message since the phone downloader emits M4A only). The cleartext transfer warning is now an in-app dialog instead of the native popup. Transfer removals have a clear owner: the main device's hidden tracks are neither copied nor shown, stale pre-v6 entries drop out.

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
