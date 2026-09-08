# Audio Codec Preference and Safe Library Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Native/subagent-driven execution is forbidden by this repository's `AGENTS.md`; execute inline with review checkpoints.

**Goal:** Add an AAC/Opus setting that controls future playback/downloads and can safely re-download tracked library songs with persisted progress while preserving likes and playlists.

**Architecture:** A shared codec domain module provides strict parsing and yt-dlp/spotDL selectors. Downloaded tracks gain filename-independent `libraryId` values, and a resumable single-worker migration service performs verified per-track swaps from a persisted journal. Settings owns the preference and migration UI; API routes validate and apply the selected codec consistently.

**Tech Stack:** Next.js 16 App Router, React 19, TypeScript, Tailwind CSS 4, Node.js filesystem/child processes, yt-dlp, spotDL, FFmpeg, Playwright test runner and browser automation.

**Spec:** `docs/superpowers/specs/2026-09-08-audio-codec-migration-design.md`

## Global Constraints

- Default codec is `aac`; missing API format parameters remain backwards-compatible AAC.
- Codec selection is strict: never silently store or stream the other codec.
- Never transcode user-uploaded or untracked local files.
- Never delete an old audio file before the replacement is downloaded, validated, moved, and atomically committed in metadata.
- Likes and playlist memberships must be synchronously persisted under filename-independent IDs before migration starts.
- Tests use temporary directories; no automated check may migrate the real `Musics` directory.
- Process one migration track at a time and reject a second active job.
- Preserve the dirty worktree and commit only files belonging to the current task.

## File Map

- Create `app/src/lib/audio-format.ts`: shared codec type, validation, selectors, extension/codec checks, and browser preference storage.
- Create `app/src/hooks/use-audio-format.ts`: hydration-safe codec preference state.
- Create `app/src/lib/library-identity.ts`: pure ID assignment/remapping helpers.
- Modify `app/src/lib/track-meta.ts`: `libraryId`, atomic metadata writes, and testable directory parameter.
- Modify `app/src/app/api/media/list/route.ts`: ensure and return stable IDs.
- Modify `app/src/hooks/use-disk-library.ts`: use stable IDs and expose legacy-to-stable mappings.
- Modify `app/src/hooks/use-library.ts`: synchronously remap and persist likes/playlists.
- Create `app/src/lib/external-audio.ts`: bounded command execution, native download, and codec probing used by downloads and migration.
- Modify `app/src/app/api/format/route.ts`, `app/src/app/api/stream/route.ts`, `app/src/app/api/download/route.ts`: validate and honor the codec.
- Modify `app/src/hooks/use-format-info.ts`, `app/src/hooks/use-download.ts`, and `app/src/components/external-results.tsx`: propagate preference and prevent stale labels.
- Create `app/src/lib/codec-migration.ts`: journal model, atomic persistence, idempotent per-track transaction, resume, and retry.
- Create `app/src/app/api/codec-migration/route.ts`: start/retry/status boundary and singleton worker.
- Create `app/src/hooks/use-codec-migration.ts`: polling and UI actions.
- Create `app/src/components/audio-format-settings.tsx`: radio cards, three-action confirmation, progress, failures, and retry.
- Modify `app/src/components/turkify-app.tsx` and `app/src/lib/i18n.ts`: Settings integration and translated copy.
- Create `app/tests/audio-format.spec.ts`, `app/tests/library-identity.spec.ts`, and `app/tests/codec-migration.spec.ts`: focused deterministic tests.
- Create `app/scripts/turkify-codec-qa.cjs`: targeted browser QA without touching the real music library.
- Modify `app/package.json`: focused test scripts.

---

### Task 1: Codec Domain and Persisted Preference

**Files:**
- Create: `app/src/lib/audio-format.ts`
- Create: `app/src/hooks/use-audio-format.ts`
- Create: `app/tests/audio-format.spec.ts`
- Modify: `app/package.json`

**Interfaces:**
- Produces: `AudioFormat`, `DEFAULT_AUDIO_FORMAT`, `parseAudioFormat(value)`, `readStoredAudioFormat()`, `writeStoredAudioFormat(format)`, `getYtDlpSelector(format)`, `getSpotDlFormat(format)`, and `matchesAudioFormat(format, codec, ext)`.
- Produces: `useAudioFormat(): { audioFormat, hydrated, setAudioFormat }`.

- [ ] **Step 1: Write the failing codec-domain tests**

```ts
import { expect, test } from "@playwright/test";
import {
  DEFAULT_AUDIO_FORMAT,
  getSpotDlFormat,
  getYtDlpSelector,
  matchesAudioFormat,
  parseAudioFormat,
} from "../src/lib/audio-format";

test("defaults only a missing codec to AAC and rejects malformed values", () => {
  expect(DEFAULT_AUDIO_FORMAT).toBe("aac");
  expect(parseAudioFormat(null)).toEqual({ ok: true, value: "aac" });
  expect(parseAudioFormat("opus")).toEqual({ ok: true, value: "opus" });
  expect(parseAudioFormat("mp3")).toEqual({ ok: false, value: null });
});

test("builds strict native selectors", () => {
  expect(getYtDlpSelector("aac")).toBe("bestaudio[ext=m4a]");
  expect(getYtDlpSelector("opus")).toBe("bestaudio[acodec=opus]");
  expect(getSpotDlFormat("aac")).toBe("m4a");
  expect(getSpotDlFormat("opus")).toBe("opus");
});

test("validates the actual downloaded codec instead of the preference label", () => {
  expect(matchesAudioFormat("aac", "aac", ".m4a")).toBe(true);
  expect(matchesAudioFormat("opus", "opus", ".webm")).toBe(true);
  expect(matchesAudioFormat("opus", "aac", ".m4a")).toBe(false);
});
```

- [ ] **Step 2: Run the test and verify RED**

Run: `node node_modules/@playwright/test/cli.js test tests/audio-format.spec.ts --workers=1`

Expected: FAIL because `src/lib/audio-format.ts` does not exist.

- [ ] **Step 3: Implement the codec domain and storage boundary**

```ts
export type AudioFormat = "aac" | "opus";
export const DEFAULT_AUDIO_FORMAT: AudioFormat = "aac";
export const AUDIO_FORMAT_STORAGE_KEY = "turkify:audio-format:v1";

export function parseAudioFormat(value: string | null | undefined) {
  if (value === null || value === undefined || value === "") {
    return { ok: true as const, value: DEFAULT_AUDIO_FORMAT };
  }
  if (value === "aac" || value === "opus") {
    return { ok: true as const, value };
  }
  return { ok: false as const, value: null };
}

export const getYtDlpSelector = (format: AudioFormat) =>
  format === "opus" ? "bestaudio[acodec=opus]" : "bestaudio[ext=m4a]";

export const getSpotDlFormat = (format: AudioFormat) =>
  format === "opus" ? "opus" : "m4a";

export function matchesAudioFormat(format: AudioFormat, codec: string, ext: string) {
  const normalized = codec.toLowerCase();
  return format === "opus"
    ? normalized === "opus" && [".opus", ".ogg", ".webm"].includes(ext.toLowerCase())
    : (normalized === "aac" || normalized.startsWith("mp4a")) && ext.toLowerCase() === ".m4a";
}
```

Add guarded `readStoredAudioFormat`/`writeStoredAudioFormat` functions using
`AUDIO_FORMAT_STORAGE_KEY`, then implement `useAudioFormat` with the same
cancelled async hydration pattern used by `LocaleProvider`. `setAudioFormat`
must write only on an explicit user action.

- [ ] **Step 4: Run focused tests and typecheck**

Run: `node node_modules/@playwright/test/cli.js test tests/audio-format.spec.ts --workers=1`

Expected: PASS.

Run: `node node_modules/typescript/bin/tsc --noEmit`

Expected: exit 0.

- [ ] **Step 5: Commit the codec domain**

```powershell
git add app/src/lib/audio-format.ts app/src/hooks/use-audio-format.ts app/tests/audio-format.spec.ts app/package.json
git commit -m "feat: add persisted audio codec preference"
```

---

### Task 2: Stable Downloaded-Track Identity

**Files:**
- Create: `app/src/lib/library-identity.ts`
- Create: `app/tests/library-identity.spec.ts`
- Modify: `app/src/lib/track-meta.ts`
- Modify: `app/src/app/api/media/list/route.ts`
- Modify: `app/src/hooks/use-disk-library.ts`
- Modify: `app/src/hooks/use-library.ts`
- Modify: `app/src/components/turkify-app.tsx`
- Modify: `app/src/app/api/download/route.ts`
- Modify: `app/src/hooks/use-download.ts`

**Interfaces:**
- Produces: `stableDownloadTrackId(libraryId): string`.
- Produces: `remapLibraryState(state, mapping): LibraryState`.
- Produces: `ensureTrackLibraryIds(dir?): Promise<TrackMetaMap>`.
- `UseDiskLibraryResult` gains `legacyIdMapping: Record<string, string>`.
- `useLibrary` gains `remapTrackIds(mapping): boolean`.

- [ ] **Step 1: Write failing identity/remap tests**

```ts
import { expect, test } from "@playwright/test";
import { remapLibraryState, stableDownloadTrackId } from "../src/lib/library-identity";

test("keeps downloaded identity stable when its filename changes", () => {
  expect(stableDownloadTrackId("lib-123")).toBe("download-lib-123");
});

test("remaps likes and every playlist without losing unrelated IDs", () => {
  const result = remapLibraryState(
    {
      likedIds: ["disk-song.m4a", "library-demo"],
      playlists: [{ id: "p1", name: "Mix", trackIds: ["disk-song.m4a"], createdAt: 1 }],
      removedTrackIds: [],
    },
    { "disk-song.m4a": "download-lib-123" },
  );
  expect(result.likedIds).toEqual(["download-lib-123", "library-demo"]);
  expect(result.playlists[0]?.trackIds).toEqual(["download-lib-123"]);
});

test("does not collapse two downloaded copies with different library IDs", () => {
  expect(stableDownloadTrackId("copy-a")).not.toBe(stableDownloadTrackId("copy-b"));
});
```

- [ ] **Step 2: Run the test and verify RED**

Run: `node node_modules/@playwright/test/cli.js test tests/library-identity.spec.ts --workers=1`

Expected: FAIL because `library-identity.ts` does not exist.

- [ ] **Step 3: Implement pure remapping and atomic metadata**

```ts
export function stableDownloadTrackId(libraryId: string): string {
  return `download-${libraryId}`;
}

export function remapLibraryState(state: LibraryState, mapping: Record<string, string>): LibraryState {
  const remap = (id: string) => mapping[id] ?? id;
  const unique = (ids: string[]) => Array.from(new Set(ids.map(remap)));
  return {
    likedIds: unique(state.likedIds),
    playlists: state.playlists.map((playlist) => ({
      ...playlist,
      trackIds: unique(playlist.trackIds),
    })),
    removedTrackIds: unique(state.removedTrackIds),
  };
}
```

Extend `TrackMetaEntry` with optional validated `libraryId`. Change metadata
writes to write `.turkify-meta.json.tmp-${process.pid}-${randomUUID()}` and
rename it over `.turkify-meta.json`.
`ensureTrackLibraryIds` assigns `crypto.randomUUID()` only to entries that have
both `origin` and `externalId`, preserving a distinct ID for duplicates.

- [ ] **Step 4: Wire stable IDs through list, library, and new downloads**

`/api/media/list` calls `ensureTrackLibraryIds()` and returns `libraryId`.
`useDiskLibrary` maps tracked rows to `download-${libraryId}` and exposes:

```ts
legacyIdMapping[`disk-${item.fileName}`] = `download-${item.libraryId}`;
```

`useLibrary.remapTrackIds` computes from current state, calls `saveLibrary`
synchronously, returns `false` without changing React state on storage failure,
and otherwise commits the remapped state. `TurkifyApp` applies mappings after
both disk data and library hydration are ready.

New downloads generate/store a `libraryId`, return it in `X-Library-Id`, and
`useDownload` uses `download-${libraryId}` instead of a filename ID.

- [ ] **Step 5: Run focused tests and verify GREEN**

Run: `node node_modules/@playwright/test/cli.js test tests/library-identity.spec.ts --workers=1`

Expected: PASS.

Run: `node node_modules/typescript/bin/tsc --noEmit`

Expected: exit 0.

- [ ] **Step 6: Commit stable identities**

```powershell
git add app/src/lib/library-identity.ts app/tests/library-identity.spec.ts app/src/lib/track-meta.ts app/src/app/api/media/list/route.ts app/src/hooks/use-disk-library.ts app/src/hooks/use-library.ts app/src/components/turkify-app.tsx app/src/app/api/download/route.ts app/src/hooks/use-download.ts
git commit -m "feat: preserve library identity across file changes"
```

---

### Task 3: Strict Codec-Aware Probe, Stream, and Download

**Files:**
- Create: `app/src/lib/external-audio.ts`
- Modify: `app/src/app/api/format/route.ts`
- Modify: `app/src/app/api/stream/route.ts`
- Modify: `app/src/app/api/download/route.ts`
- Modify: `app/src/hooks/use-format-info.ts`
- Modify: `app/src/hooks/use-download.ts`
- Modify: `app/src/components/external-results.tsx`
- Modify: `app/src/components/turkify-app.tsx`
- Modify: `app/tests/audio-format.spec.ts`

**Interfaces:**
- Produces: `runBoundedCommand(command, args, timeoutMs)`.
- Produces: `downloadExternalAudio({ origin, externalId, title, format, outputDir }): Promise<string>`.
- Produces: `probeAudioFile(filePath, format): Promise<{ codec, ext }>`.
- `useFormatInfo(tracks, audioFormat)` and `useDownload(audioFormat)` consume `AudioFormat`.

- [ ] **Step 1: Add failing selector and stale-key tests**

Add literal assertions that catch a route reverting to `bestaudio/best` or
sharing stale cache data:

```ts
test("separates AAC and Opus probe requests", () => {
  const track = { id: "youtube-abc123", source: "youtube", videoId: "abc123" } as const;
  expect(buildFormatSearchParams("aac", track)).toBe("v=abc123&format=aac");
  expect(buildFormatSearchParams("opus", track)).toBe("v=abc123&format=opus");
  expect(buildFormatCacheKey("aac", track)).not.toBe(buildFormatCacheKey("opus", track));
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node node_modules/@playwright/test/cli.js test tests/audio-format.spec.ts --workers=1`

Expected: FAIL because the client query builder does not exist.

- [ ] **Step 3: Extract bounded external audio operations**

Move child-process timeout handling into `external-audio.ts`. Build yt-dlp args
with `getYtDlpSelector(format)` and spotDL args with:

```ts
["-m", "spotdl", "--output", output, "--format", getSpotDlFormat(format), "--bitrate", "disable", "download", sourceUrl]
```

Probe with the installed FFmpeg using `["-hide_banner", "-i", filePath]` and
parse the first audio stream's `Audio: ${codec}` token. Require
`matchesAudioFormat` and a
file size from 1 KiB through 80 MiB. Never return raw stderr to the client.

- [ ] **Step 4: Apply strict format validation to all three routes**

For query routes:

```ts
const parsedFormat = parseAudioFormat(request.nextUrl.searchParams.get("format"));
if (!parsedFormat.ok) {
  return NextResponse.json({ error: "Geçersiz ses formatı." }, { status: 400 });
}
```

For download JSON, pass `record.format` through the same parser. Replace every
hard-coded `bestaudio/best`, `bestaudio[ext=m4a]/bestaudio`, and spotDL `m4a`
argument with the strict selected-format helpers.

- [ ] **Step 5: Propagate codec through client playback/download/badges**

- `handlePlayExternal` appends `format=${audioFormat}`.
- `useDownload(audioFormat)` adds `format` to its POST body and uses `.opus` or
  `.m4a` only as a last-resort filename fallback.
- `useFormatInfo(tracks, audioFormat)` includes format in its request/cache key.
- On format change, increment a generation ref, clear displayed info, and
  ignore responses whose captured generation is stale.
- `ExternalResults` receives `audioFormat` and forwards it to both hooks.

- [ ] **Step 6: Run tests, typecheck, and lint**

Run: `node node_modules/@playwright/test/cli.js test tests/audio-format.spec.ts --workers=1`

Expected: PASS.

Run: `node node_modules/typescript/bin/tsc --noEmit`

Expected: exit 0.

Run: `node node_modules/eslint/bin/eslint.js src/lib/audio-format.ts src/lib/external-audio.ts src/app/api/format/route.ts src/app/api/stream/route.ts src/app/api/download/route.ts src/hooks/use-format-info.ts src/hooks/use-download.ts src/components/external-results.tsx src/components/turkify-app.tsx`

Expected: no errors.

- [ ] **Step 7: Commit codec-aware media paths**

```powershell
git add app/src/lib/external-audio.ts app/src/app/api/format/route.ts app/src/app/api/stream/route.ts app/src/app/api/download/route.ts app/src/hooks/use-format-info.ts app/src/hooks/use-download.ts app/src/components/external-results.tsx app/src/components/turkify-app.tsx app/tests/audio-format.spec.ts
git commit -m "feat: honor selected codec across media paths"
```

---

### Task 4: Resumable Transactional Migration Service

**Files:**
- Create: `app/src/lib/codec-migration.ts`
- Create: `app/tests/codec-migration.spec.ts`
- Modify: `app/src/lib/track-meta.ts`

**Interfaces:**
- Produces: `CodecMigrationJob`, `CodecMigrationFailure`, `MigrationDependencies`.
- Produces: `createCodecMigrationService(deps)` with `start(format)`, `retry(jobId)`, `getStatus()`, and `run(jobId)`.
- Consumes: `downloadExternalAudio`, `probeAudioFile`, atomic track metadata helpers, and `AudioFormat`.

- [ ] **Step 1: Write failing migration tests against a temporary directory**

```ts
test("keeps the old file when replacement download fails and lists the song", async () => {
  const service = createCodecMigrationService({
    musicsDir: tempDir,
    download: async () => { throw new Error("source unavailable"); },
    probe: async () => ({ codec: "opus", ext: ".webm" }),
    makeId: () => "job-1",
    now: () => 100,
  });
  const job = await service.start("opus");
  await service.run(job.id);
  expect(await fs.readFile(oldPath, "utf8")).toBe("old-audio");
  expect((await service.getStatus())?.failures).toEqual([
    { libraryId: "lib-1", title: "Song One", code: "download_failed", message: "Kaynak indirilemedi." },
  ]);
});

test("commits metadata before deleting the old file", async () => {
  const events: string[] = [];
  const service = createCodecMigrationService(makeSuccessfulDeps(tempDir, events));
  const job = await service.start("opus");
  await service.run(job.id);
  expect(events.indexOf("metadata_committed")).toBeLessThan(events.indexOf("old_deleted"));
  expect(await fs.stat(newPath)).toBeTruthy();
  await expect(fs.stat(oldPath)).rejects.toThrow();
});

test("resumes cleanup after interruption following metadata commit", async () => {
  const first = createCodecMigrationService(makeCrashAfterCommitDeps(tempDir));
  const job = await first.start("opus");
  await expect(first.run(job.id)).rejects.toThrow("simulated crash");
  const resumed = createCodecMigrationService(makeSuccessfulDeps(tempDir));
  await resumed.run(job.id);
  expect((await resumed.getStatus())?.state).toBe("completed");
});
```

Add table-driven tests with literal terminal states:

```ts
for (const scenario of [
  { name: "manual file is excluded", expected: { total: 0, manualCount: 1 } },
  { name: "target codec is skipped", expected: { completed: 1, skipped: 1 } },
]) {
  test(scenario.name, async () => {
    const status = await runMigrationFixture(scenario.name);
    expect(status).toMatchObject(scenario.expected);
  });
}

test("retry queues only failed library IDs", async () => {
  const retry = await completedService.retry("job-1");
  expect(retry.tracks.map((item) => item.libraryId)).toEqual(["failed-lib"]);
});

test("corrupted journal never deletes an audio file", async () => {
  await fs.writeFile(jobPath, "not-json", "utf8");
  await expect(service.getStatus()).rejects.toThrow("migration_state_invalid");
  expect(await fs.readFile(oldPath, "utf8")).toBe("old-audio");
});
```

- [ ] **Step 2: Run migration tests and verify RED**

Run: `node node_modules/@playwright/test/cli.js test tests/codec-migration.spec.ts --workers=1`

Expected: FAIL because `codec-migration.ts` does not exist.

- [ ] **Step 3: Implement atomic job persistence and queue creation**

Use `.turkify-codec-migration.json` and a UUID-suffixed temporary file. Validate
every parsed field before accepting persisted state. `start` snapshots only
metadata entries with `libraryId`, `origin`, and `externalId`; it records the
manual/untracked count separately. Progress is:

```ts
const percent = total === 0 ? 100 : Math.floor((completed * 100) / total);
```

Reject `start` while a persisted job is `running`.

- [ ] **Step 4: Implement the idempotent per-track state machine**

Use explicit states:

```ts
type MigrationTrackState =
  | "pending"
  | "downloading"
  | "replacement_ready"
  | "metadata_committed"
  | "completed"
  | "skipped"
  | "failed";
```

Persist after each transition. On resume, `metadata_committed` verifies the new
file and metadata before deleting only the recorded old audio path. Paths must
be basename-validated and remain inside `musicsDir`. A failure before metadata
commit removes only staging/new replacement files created by that track and
retains the old file. Continue to the next track after normalized failure.

- [ ] **Step 5: Implement failed-only retry**

`retry(jobId)` validates the completed job ID and creates a new job snapshot
from items whose state is `failed` and whose original metadata/file still
exist. It never queues completed or skipped entries.

- [ ] **Step 6: Run migration tests and verify GREEN**

Run: `node node_modules/@playwright/test/cli.js test tests/codec-migration.spec.ts --workers=1`

Expected: all migration tests PASS using only temporary directories.

Run: `node node_modules/typescript/bin/tsc --noEmit`

Expected: exit 0.

- [ ] **Step 7: Commit migration core**

```powershell
git add app/src/lib/codec-migration.ts app/tests/codec-migration.spec.ts app/src/lib/track-meta.ts
git commit -m "feat: add resumable codec migration engine"
```

---

### Task 5: Migration API and Client Polling

**Files:**
- Create: `app/src/app/api/codec-migration/route.ts`
- Create: `app/src/hooks/use-codec-migration.ts`
- Modify: `app/tests/codec-migration.spec.ts`

**Interfaces:**
- API: `GET /api/codec-migration` returns `{ job: CodecMigrationJob | null }`.
- API: `POST /api/codec-migration` accepts `{ action: "start", format }` or `{ action: "retry", jobId }`.
- Produces: `useCodecMigration()` with `job`, `isLoading`, `error`, `start(format)`, and `retry(jobId)`.

- [ ] **Step 1: Add failing boundary/state tests**

Test the request parser and service error mapping, not Next.js framework
internals:

```ts
test("rejects malformed migration commands", () => {
  expect(parseMigrationCommand({ action: "start", format: "mp3" })).toEqual({
    ok: false,
    status: 400,
    error: "Geçersiz ses formatı.",
  });
  expect(parseMigrationCommand({ action: "retry", jobId: "../job" }).ok).toBe(false);
});

test("maps a second active job to conflict without exposing internals", () => {
  expect(toMigrationHttpError(new MigrationConflictError())).toEqual({
    status: 409,
    error: "Bir format değiştirme işlemi zaten sürüyor.",
  });
});
```

- [ ] **Step 2: Run tests and verify RED**

Run: `node node_modules/@playwright/test/cli.js test tests/codec-migration.spec.ts --workers=1`

Expected: FAIL on the missing request-command parser.

- [ ] **Step 3: Implement route command parsing and singleton execution**

Export a pure `parseMigrationCommand(value)` for tests. Route POST parses and
starts/retries; after returning the accepted job, it calls `void ensureRunning`
on a module singleton. GET loads the journal, resumes a running job if no worker
promise exists, and returns current status. Normalize errors to 400/409/500/502
without exposing paths or command stderr.

- [ ] **Step 4: Implement polling hook**

On mount fetch status once. While `job.state === "running"`, poll every 750 ms;
clear the timer on unmount. `start` and `retry` update the returned job
immediately, then polling owns subsequent progress. Guard late responses with a
request generation ref.

- [ ] **Step 5: Run tests, typecheck, and focused lint**

Run: `node node_modules/@playwright/test/cli.js test tests/codec-migration.spec.ts --workers=1`

Expected: PASS.

Run: `node node_modules/typescript/bin/tsc --noEmit`

Expected: exit 0.

- [ ] **Step 6: Commit API and polling**

```powershell
git add app/src/app/api/codec-migration/route.ts app/src/hooks/use-codec-migration.ts app/tests/codec-migration.spec.ts
git commit -m "feat: expose persisted codec migration progress"
```

---

### Task 6: Settings UI, Decision Dialog, Progress, and Failures

**Files:**
- Create: `app/src/components/audio-format-settings.tsx`
- Modify: `app/src/components/turkify-app.tsx`
- Modify: `app/src/lib/i18n.ts`
- Create: `app/scripts/turkify-codec-qa.cjs`

**Interfaces:**
- Consumes: `useAudioFormat`, `useCodecMigration`, and `useLibrary.remapTrackIds`.
- Produces: user-visible codec cards, three-action dialog, progress panel, failure list, and retry action.

- [ ] **Step 1: Write failing targeted browser QA**

Create a focused script using the existing `.playwright` browser path and an
existing built server. Intercept `/api/codec-migration`, `/api/format`,
`/api/stream`, and `/api/download` with complete response shapes. Assertions:

```js
await settings.getByRole("radio", { name: /Opus/ }).click();
await expect(dialog.getByRole("button", { name: "Mevcut indirmeleri de değiştir" })).toBeVisible();
await expect(dialog.getByRole("button", { name: "Yalnızca bundan sonraki indirmelerde kullan" })).toBeVisible();
await expect(dialog.getByRole("button", { name: "Vazgeç" })).toBeVisible();

await dialog.getByRole("button", { name: "Yalnızca bundan sonraki indirmelerde kullan" }).click();
assert.strictEqual(await page.evaluate(() => localStorage.getItem("turkify:audio-format:v1")), "opus");
assert.strictEqual(migrationStartCalls, 0);

await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
await expect(page.getByText("Başarısız şarkılar")).toBeVisible();
await expect(page.getByText("Song One")).toBeVisible();
await expect(page.getByText("Elle yüklediğin dosyalar değiştirilmez.")).toBeVisible();
```

Seed a liked ID and playlist in localStorage, reload, and assert both still show
the same track after the mocked job completes.

- [ ] **Step 2: Run browser QA and verify RED**

Run after a production build/server: `node scripts/turkify-codec-qa.cjs`

Expected: FAIL because the codec Settings controls do not exist.

- [ ] **Step 3: Add complete Turkish and English message contracts**

Extend `Messages.settings` with an `audioFormat` group so TypeScript rejects
missing copy in either language:

```ts
audioFormat: {
  title: string;
  description: string;
  opusTitle: string;
  opusDescription: string;
  aacTitle: string;
  aacDescription: string;
  migrateExisting: string;
  futureOnly: string;
  cancel: string;
  progressLabel: string;
  manualNote: string;
  failuresTitle: string;
  retry: string;
}
```

The Turkish values include exactly `Opus — Daha yüksek kalite`,
`AAC — Apple cihazları için en uygun`, `Elle yüklediğin dosyalar değiştirilmez.`,
and `Başarısız şarkılar`; English receives complete equivalents.

- [ ] **Step 4: Implement accessible Settings component**

Use a `radiogroup` with two 44px-minimum radio cards and `aria-checked`. Clicking
the inactive card opens a labelled modal with exactly the three approved
actions. The future-only action writes the preference and closes without any
migration request. The migrate action first calls the synchronous library-ID
remap; if it returns false, show an error and do not call POST.

Render progress as:

```tsx
<div
  role="progressbar"
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={job.percent}
  aria-label={t.settings.codecProgressLabel}
>
  <span style={{ width: `${job.percent}%` }} />
</div>
```

List `job.failures` by stable `libraryId`, title, and safe message. Show retry
only when the job is complete and failures exist. Disable both radio cards
while a job is running.

- [ ] **Step 5: Wire Settings and media consumers**

`TurkifyApp` creates each hook once and passes the explicit values:

```tsx
const codec = useAudioFormat();
const migration = useCodecMigration();

<AudioFormatSettings
  audioFormat={codec.audioFormat}
  migration={migration.job}
  onFutureOnly={codec.setAudioFormat}
  onMigrate={handleCodecMigration}
  onRetry={migration.retry}
/>
```

Render it before service connections and pass `codec.audioFormat` to external
playback/results. Changing preference does not modify the currently playing
`HTMLAudioElement` source.

- [ ] **Step 6: Run targeted browser QA and verify GREEN**

Run: `node scripts/turkify-codec-qa.cjs`

Expected: PASS for cancel, future-only, migrate/progress, reload, failures,
retry, manual note, and playlist/like preservation; no console/page errors.

- [ ] **Step 7: Commit Settings UI**

```powershell
git add app/src/components/audio-format-settings.tsx app/src/components/turkify-app.tsx app/src/lib/i18n.ts app/scripts/turkify-codec-qa.cjs
git commit -m "feat: add codec migration controls and progress"
```

---

### Task 7: Full Verification and Live Codec Smoke

**Files:**
- Modify only if a failure proves a task-scoped defect.

**Interfaces:**
- Consumes all earlier tasks; produces final evidence only.

- [ ] **Step 1: Run all deterministic focused tests**

Run: `node node_modules/@playwright/test/cli.js test tests/audio-format.spec.ts tests/library-identity.spec.ts tests/codec-migration.spec.ts --workers=1`

Expected: all PASS.

- [ ] **Step 2: Run static verification**

Run: `node node_modules/typescript/bin/tsc --noEmit`

Expected: exit 0.

Run: `node node_modules/eslint/bin/eslint.js .`

Expected: no errors; report existing warnings separately.

Run: `npm run build`

Expected: production build succeeds.

- [ ] **Step 3: Run targeted browser verification**

Run: `node scripts/turkify-codec-qa.cjs`

Expected: all codec UI/migration groups PASS with no console or runtime errors.

- [ ] **Step 4: Verify real native AAC and Opus in a temporary directory**

Use the same known public YouTube sample for both strict selectors, save only to
a temporary directory, then inspect with the production `probeAudioFile` path.
Expected: AAC reports AAC in M4A; Opus reports Opus in WebM/Ogg. Remove only the
validated temporary directory afterward. Do not call the migration endpoint.

- [ ] **Step 5: Verify diff hygiene and real-library immutability**

Run: `git diff --check`

Expected: exit 0.

Compare the pre-verification names, sizes, and hashes under the real `Musics`
directory with the post-verification snapshot. Expected: no changes.

If Steps 1-5 reveal a task-scoped defect, return to the owning task's failing
test, make the smallest correction, rerun that task's checks, and commit with
that task's exact file list. If no defect appears, verification creates no
commit.
