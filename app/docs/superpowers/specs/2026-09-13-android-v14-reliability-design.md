# Turkify Android V14 Reliability Design

## Objective

V14 must make Android recognize Turkify as an active media application, route headset and system transport controls to the existing player, reduce background playback starvation and remove the permanent Web Audio processing cost after effects are disabled. It must also make API-key/listening-history transfer failures visible and reliable, and make an undownloaded liked YouTube track clearly download-then-play or show a durable error.

## Confirmed causes

- `TurkifyPlaybackService` currently owns only a foreground notification and `PARTIAL_WAKE_LOCK`. It has no native `MediaSession`, `PlaybackState`, media-button actions, or `AudioFocus` ownership.
- The React player attempts the browser Media Session API, but the Android WebView does not expose that session to the device as a reliable native media session on the tested phone.
- Once `createMediaElementSource` routes the shared `<audio>` element into the Web Audio graph, returning EQ, bass, and reverb to neutral cannot return that element to direct playback. The convolver, filters, limiter, and 4x WaveShaper remain in the route until the hook unmounts.
- Android settings/history transfer treats every HTTP, JSON, validation, and storage failure as an optional success. The transfer job can report `done` without indicating that the shared bundle was absent or rejected.
- Completed-transfer adoption is announced only after an observed `running -> done` poll transition. Mounting or resuming after completion can miss that transition.
- `useDownload` calls `crypto.randomUUID()` before its error-handling block. A WebView without that method rejects the click before progress or error state is created.

## Scope

### Native media control plane

`TurkifyPlaybackService` will own an Android framework `MediaSession` and `AudioFocus` request while playback is active. It will publish `PlaybackState` and `MediaMetadata`, create a `MediaStyle` notification with previous/play-pause/next actions, and translate system/headset actions into package-private app broadcasts.

`MainActivity` will register a non-exported receiver for those broadcasts and dispatch a `turkify-native-media-action` DOM event into the WebView. The React player will validate the event detail and invoke its existing play, pause, next, and previous operations. This is a control bridge: the current WebView player remains the decoder, so existing queue, persistence, EQ, and remix semantics remain intact.

The service will request `AUDIOFOCUS_GAIN` with music usage/content attributes. Permanent and transient focus loss will pause through the same native-to-web command bridge; focus gain will not autoplay unless playback was paused specifically by transient focus loss.

`MainActivity` will mark the app WebView renderer as important on supported Android versions. This does not replace the foreground service or guarantee CPU frequency; it prevents the renderer from being deliberately treated as dispensable while music is active.

### Web Audio direct-playback restoration

Audio-element construction and event wiring in `use-audio-player.ts` will be moved behind a small lifecycle helper inside the hook. When EQ is flat and both bass and reverb are zero, an existing Web Audio graph will be retired by:

1. capturing source, time, volume, mute state, playback rate, and whether playback was active;
2. pausing and detaching the graph-routed element;
3. disconnecting the graph and closing its `AudioContext`;
4. creating and wiring a fresh `<audio>` element that has never passed through `createMediaElementSource`;
5. restoring the source/time and resuming only if the previous element had been playing.

Speed alone remains on the element through `playbackRate` and does not activate Web Audio. Enabling EQ, bass, or reverb later lazily creates a new graph as today.

### Transfer bundle reliability

`TurkifyTransfer.pullSettings` will return a structured result rather than swallowing all failures. The transfer job will expose:

- `settingsState`: `pulled`, `not_staged`, or `error`;
- `settingsError`: a bounded user-readable message for HTTP, parsing, validation, or storage failure;
- `historyEntries`: the number of valid listening-history records stored.

Audio transfer may still finish if optional settings fail, but the UI must show the warning and must not describe the entire transfer as fully successful. A valid bundle will be written before the job enters `done`.

The React settings page will announce every previously unseen completed job once, keyed by its stable start timestamp rather than only by an observed state transition. Startup adoption and completion adoption will share one function, and adoption failures will become visible instead of being discarded.

The desktop staging remains memory-only with a 30-minute TTL to avoid persisting API secrets. V14 will report `not_staged` explicitly if the user did not press Share, the TTL expired, or the desktop server restarted.

### Liked external-track download and autoplay

A non-security `createProgressId` helper will use `crypto.randomUUID()` when available and a timestamp/counter/random fallback otherwise. `useDownload.download` will accept an optional failure callback so download-then-play callers can keep a visible message after a failure.

Tapping an undownloaded liked external track will show download progress, play it only after the saved local file is returned, and display the downloader's actual error when it cannot complete. The existing saved `Merry-Go-Round of Life` record remains unchanged because its YouTube ID and AAC/M4A format were independently verified.

## Version and artifact

- Android `versionCode`: `14`
- Android `versionName`: `1.5.8`
- Release artifact: `dist/Turkify-Android-arm64-v14.apk`
- README status and install filename will refer to V14.
- Previous APKs remain recoverable; no user music, library, signing material, or app-private phone data is deleted.

## Testing

TDD will cover each new boundary before implementation:

- valid and invalid native media commands;
- progress-ID generation with and without `crypto.randomUUID`;
- transfer settings-result status and history count;
- one-time adoption of an already-completed transfer;
- download failure callback used by download-then-play;
- neutral-effect transition requesting a direct audio-element rebuild.

Final verification will run the complete Node unit suite, Python downloader suite, TypeScript, ESLint, mobile Vite build, Gradle Java unit tests, and signed release build. The APK manifest/version, SHA-256, size, and packaged web/native sources will be inspected after copying it to `dist`.

Physical headset controls, lock-screen media presentation, audio focus against another media app, background/screen-off crackle, and real LAN transfer require an Android phone. They must remain explicitly marked as device checks if no `adb` device becomes available.

## Non-goals

- Moving decoding and the entire queue to Media3/ExoPlayer.
- Reimplementing EQ/reverb with native Android audio effects.
- Persisting API secrets on the desktop staging server.
- Changing desktop, iOS, Linux, or macOS playback behavior.
- Deleting or rewriting the user's music/library data.
