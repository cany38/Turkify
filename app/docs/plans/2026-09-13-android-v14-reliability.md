# Android V14 Reliability Implementation Plan

> **For implementation:** Execute this plan task-by-task and keep checkbox (`- [ ]`) state current. Use delegation only when tasks are genuinely independent and the environment supports it.

**Goal:** Produce a signed Android V14 APK with native media recognition/headset controls, a direct-playback escape from neutral Web Audio effects, observable API/history transfer, and reliable liked-track download-then-play feedback.

**Architecture:** Keep the existing WebView audio decoder and add an Android framework `MediaSession`/`AudioFocus` control plane that sends validated commands back to the React player. Extract small pure helpers for the new browser and Java contracts, then integrate them into the existing hooks/service. Preserve memory-only secret staging and make transfer results explicit rather than silently successful.

**Tech Stack:** React 19, TypeScript, Capacitor 8, Android Java API 26+, Android framework MediaSession/AudioManager, Node test runner, JUnit 4, Gradle 8.14.3, Chaquopy/Python.

**Spec:** `docs/superpowers/specs/2026-09-13-android-v14-reliability-design.md`

## Global Constraints

- Android `versionCode` is `14`; `versionName` is `1.5.8`.
- Do not migrate decoding to Media3/ExoPlayer in V14.
- Do not persist API secrets on the desktop staging server.
- Do not delete or rewrite user music, library data, signing material, or previous APKs.
- Keep desktop, iOS, Linux, and macOS playback behavior unchanged.
- Physical headset/background checks remain unverified unless an `adb` device becomes available.

---

### Task 1: Browser-side reliability contracts

**Files:**
- Create: `src/lib/android-runtime.ts`
- Create: `tests/android-runtime.spec.mjs`
- Modify: `src/hooks/use-download.ts`
- Modify: `src/hooks/use-audio-player.ts`
- Modify: `src/components/device-settings.tsx`

**Interfaces:**
- Produces `createProgressId(cryptoLike?, now?, random?) -> string` for non-security download progress IDs.
- Produces `readNativeMediaAction(value) -> "play" | "pause" | "next" | "previous" | null`.
- Produces `completedTransferAnnouncementKey(job) -> string | null`.
- Produces `shouldRestoreDirectPlayback(graphActive, remix, eq) -> boolean`.

- [x] **Step 1: Write the failing Node tests**

```js
assert.match(createProgressId(undefined, () => 123, () => 0.5), /^fallback-123-/);
assert.equal(readNativeMediaAction({ action: "next" }), "next");
assert.equal(readNativeMediaAction({ action: "delete" }), null);
assert.equal(completedTransferAnnouncementKey({ id: "j1", state: "done" }), "j1");
assert.equal(shouldRestoreDirectPlayback(true, { speed: 1, reverb: 0, bass: 0 }, [0,0,0,0,0,0,0,0]), true);
```

- [x] **Step 2: Run `npm run test:unit` and verify the new module test fails because it is missing.**

- [x] **Step 3: Implement the four pure helpers with literal allowlists and bounded fallback IDs.**

- [x] **Step 4: Run `npm run test:unit`; verify the helper tests pass.**

- [x] **Step 5: Integrate `createProgressId`, the native media event listener, one-time completed-job announcement, and neutral-graph restoration into existing code.**

- [x] **Step 6: Run unit tests and `npm run typecheck`; inspect failures before continuing.**

### Task 2: Native media session and audio focus

**Files:**
- Create: `android/app/src/main/java/com/cany38/turkify/TurkifyPlaybackContract.java`
- Create: `android/app/src/test/java/com/cany38/turkify/TurkifyPlaybackContractTest.java`
- Modify: `android/app/src/main/java/com/cany38/turkify/TurkifyPlaybackService.java`
- Modify: `android/app/src/main/java/com/cany38/turkify/MainActivity.java`
- Modify: `android/app/src/main/AndroidManifest.xml`

**Interfaces:**
- Produces package-private broadcast action `com.cany38.turkify.playback.COMMAND` with validated extra `command`.
- Consumes `/api/playback/state` updates already emitted by React.
- Produces DOM event `turkify-native-media-action` with `{action}`.

- [x] **Step 1: Write failing JUnit tests for the command allowlist and transport-action mapping.**

```java
assertEquals("next", TurkifyPlaybackContract.cleanCommand("next"));
assertNull(TurkifyPlaybackContract.cleanCommand("delete"));
assertEquals(TurkifyPlaybackContract.COMMAND_PAUSE,
        TurkifyPlaybackContract.commandForServiceAction(TurkifyPlaybackContract.ACTION_PAUSE));
```

- [x] **Step 2: Run Gradle `testDebugUnitTest`; verify failure because the contract does not exist.**

- [x] **Step 3: Implement the pure contract, then rerun its JUnit test to green.**

- [x] **Step 4: Add native `MediaSession`, callback handlers, `PlaybackState`, metadata, `MediaStyle` notification actions, `AudioFocusRequest`, and lifecycle cleanup to the service.**

- [x] **Step 5: Register the non-exported command receiver in `MainActivity`, dispatch the validated DOM event, set renderer priority, and unregister on destroy.**

- [x] **Step 6: Compile and run the complete Gradle unit suite. Replace the stale MP3 validator assertion with the current multi-format contract so unrelated legacy expectations do not keep the suite red.**

### Task 3: Observable settings and listening-history transfer

**Files:**
- Create: `android/app/src/main/java/com/cany38/turkify/TurkifySettingsPullResult.java`
- Create: `android/app/src/test/java/com/cany38/turkify/TurkifySettingsPullResultTest.java`
- Modify: `android/app/src/main/java/com/cany38/turkify/TurkifyTransfer.java`
- Modify: `src/components/device-settings.tsx`

**Interfaces:**
- Produces immutable states `pulled`, `not_staged`, and `error`, plus bounded `error` and non-negative `historyEntries`.
- Adds `settingsState`, `settingsError`, and `historyEntries` to transfer-job JSON.

- [x] **Step 1: Write failing JUnit tests for pulled/not-staged/error result serialization and history-count clamping.**

```java
assertEquals("pulled", TurkifySettingsPullResult.pulled(4).state);
assertEquals(4, TurkifySettingsPullResult.pulled(4).historyEntries);
assertEquals(0, TurkifySettingsPullResult.pulled(-1).historyEntries);
assertEquals("not_staged", TurkifySettingsPullResult.notStaged().state);
```

- [x] **Step 2: Run the focused JUnit test and verify the missing class fails compilation.**

- [x] **Step 3: Implement the result and change `pullSettings` to classify HTTP, absent bundle, invalid bundle, and storage exceptions.**

- [x] **Step 4: Put the result on the job before `done`; expose it in JSON and render a specific warning in device settings.**

- [x] **Step 5: Run Gradle unit tests, Node unit tests, and TypeScript.**

### Task 4: Liked-track download-then-play feedback

**Files:**
- Modify: `src/hooks/use-download.ts`
- Modify: `src/components/turkify-app.tsx`
- Test: `tests/android-runtime.spec.mjs`

**Interfaces:**
- Extends `download(track, onSaved, formatOverride?, onFailure?)` with `onFailure(message)`.
- Keeps current callers source-compatible.

- [x] **Step 1: Add a browser helper regression test proving fallback IDs remain unique across successive calls.**

- [x] **Step 2: Verify the uniqueness regression test against the monotonic sequence already introduced with the fallback helper.**

- [x] **Step 3: Implement monotonic fallback uniqueness and call `onFailure` for HTTP, thrown, and malformed-response failures.**

- [x] **Step 4: Pass `onFailure` from both external download-then-play paths and keep its message visible until user action or a later success.**

- [x] **Step 5: Run Node unit tests and TypeScript.**

### Task 5: Version, documentation, and signed artifact

**Files:**
- Modify: `android/app/build.gradle`
- Modify: `README.md`
- Create: `dist/Turkify-Android-arm64-v14.apk` from the signed release output.

**Interfaces:**
- Produces package `com.cany38.turkify`, versionCode `14`, versionName `1.5.8`.

- [x] **Step 1: Set version metadata and document V14 behavior/device-test limits.**

- [x] **Step 2: Run `npm run test:unit`, Python unit tests, `npm run typecheck`, `npm run lint`, and `npm run mobile:build`.**

- [x] **Step 3: Sync Capacitor Android assets and run complete Gradle unit tests.**

- [x] **Step 4: Run signed `assembleRelease`; verify exit code zero and inspect `output-metadata.json`.**

- [x] **Step 5: Copy the release APK to `dist/Turkify-Android-arm64-v14.apk`, then record SHA-256, byte size, package version, and packaged asset/native symbols.**

- [x] **Step 6: Re-read this plan and spec line by line; report passed checks separately from unavailable real-phone checks.**

## Repository note

`turkify android/app` is not inside a Git repository, so task checkpoints use fresh test/build evidence rather than commits. No unrelated Git worktree is modified.

