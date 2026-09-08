# Audio Codec Preference and Safe Library Migration

Date: 2026-09-08

## Goal

Let the user choose Opus or AAC in Settings. The selected codec controls future
format badges, streaming, and downloads. When the codec changes, the user may
also choose to re-download existing Turkify-downloaded songs in the selected
codec without losing likes or playlist membership.

"Convert" in the UI means re-download from the original external source. The
application must not transcode an existing lossy file into another lossy codec.

## Scope

Included:

- A persisted `opus | aac` preference, defaulting to AAC to preserve current
  behavior.
- Settings controls and explanatory copy for both codecs.
- A three-way decision when the codec changes: migrate existing downloads,
  use the new codec only for future downloads, or cancel.
- Honest codec/bitrate badges based on the selected download/stream selector.
- A persisted, resumable server-side migration job with progress reporting.
- Stable library identities that do not depend on a file name or extension.
- Per-track failure reporting and retry.
- Preservation of likes and playlist membership.

Excluded:

- Transcoding user-uploaded or otherwise untracked local files.
- Deleting or changing a local file whose Turkify download provenance cannot be
  established from Turkify metadata.
- Converting the built-in catalogue files.
- Running more than one codec migration at the same time.

## User Experience

Settings gets an **Audio format / Ses formatı** section with two accessible
radio cards:

- **Opus — Higher quality / Daha yüksek kalite.** Copy explains that Opus is
  more efficient and usually provides better quality at a comparable bitrate.
- **AAC — Best for Apple devices / Apple cihazları için en uygun.** Copy
  explains that AAC/M4A offers the widest compatibility across iPhone, iPad,
  Mac, and older Safari versions.

Choosing the inactive codec opens a dialog with three actions:

1. **Migrate existing downloads / Mevcut indirmeleri de değiştir**
2. **Future downloads only / Yalnızca bundan sonraki indirmelerde kullan**
3. **Cancel / Vazgeç**

The preference is committed only after action 1 or 2. Cancel leaves both the
preference and files unchanged.

Action 2 changes format probing, streaming, and all future downloads
immediately. Existing files are untouched.

Action 1 also starts a migration job. While it runs, Settings shows:

- an accessible progress bar with integer percentage;
- completed and total eligible track counts;
- the track currently being processed;
- succeeded, skipped, and failed counts;
- a small permanent note that manually uploaded files are not changed.

If migration completes with failures, each failed song is listed by title with
a short safe error reason. A retry action creates a job containing only the
failed eligible songs. Failed songs retain their old playable files.

Changing codec is disabled while a migration is active. Navigation remains
available. Reloading the page restores the current job and progress panel.
The song already playing is not interrupted; the new codec is used on the next
external playback.

## Codec Selection Contract

The client sends `format=opus|aac` to the format, stream, and download routes.
Every route validates this value and defaults missing values to AAC for
backwards compatibility.

- Opus selects an Opus audio-only source and stores the native Opus/WebM result.
- AAC selects an M4A/AAC audio-only source and stores the native M4A result.
- Spotify-backed downloads pass `--format opus|m4a --bitrate disable` to
  spotDL so the chosen native codec is kept without a second lossy conversion.

The chosen codec is strict for streaming and downloads: if that native source
cannot be obtained and validated, the operation fails rather than silently
storing the other codec. The badge displays the probed actual codec and bitrate,
never merely echoes the preference; when the selected codec is unavailable it
shows no misleading alternate-codec result. Format cache keys include the
preference so changing it forces fresh badges. Late responses from the previous
preference must not overwrite new results.

## Stable Library Identity

Downloaded-file metadata gains a `libraryId` generated once per downloaded
file. `libraryId` is independent of its file name, extension, codec, and
external source identifier. Duplicate downloads of the same external song
therefore remain separate library entries and can preserve separate playlist
membership.

For tracked legacy downloads, the client remaps:

`disk-<old file name>` -> `download-<libraryId>`

The remap updates liked IDs and every playlist's track IDs, removes duplicates
within each ID collection, and is synchronously persisted before the client is
allowed to call the migration start endpoint. If persistence is unavailable or
fails, existing-file migration is blocked with an error; no destructive work
starts. Disk-library rows use `download-<libraryId>` after metadata has one.
Manual files continue to use their filename-based disk IDs because they are
never renamed by codec migration.

Existing metadata currently identifies two files as definite Turkify
downloads. Other current files have no reliable Turkify provenance and are
treated as manual/untracked, so they remain untouched.

## Migration Job Model

Migration state is written under `Musics` as an application-private JSON file
and updated atomically through a temporary file plus rename. It contains:

- job ID, target codec, state, creation/update timestamps;
- a snapshot of eligible `libraryId` values;
- current index and per-track states;
- original and replacement file names;
- safe failure codes/messages;
- completed, succeeded, skipped, and failed counts.

Only metadata entries with a valid `libraryId`, `origin`, and `externalId` are
eligible. Entries already stored in the target codec are marked skipped.
Untracked/manual files are counted separately for the UI note but never placed
in the job queue.

The API surface is:

- `POST /api/codec-migration` starts a job or retries a supplied failed-job ID.
- `GET /api/codec-migration` returns current status and ensures an unfinished
  persisted job is resumed after a server/module restart.

A module-level singleton prevents duplicate workers in the normal local Next.js
process. The persisted job ID and current per-track state make every step
idempotent when status polling resumes a job. Processing concurrency is one to
avoid saturating the network, CPU, or YouTube/Spotify providers.

## Per-Track Safety Sequence

Each eligible song is processed as a small transaction:

1. Reconstruct its trusted Spotify or YouTube source from validated metadata.
2. Download the selected codec to a job-specific staging directory on the same
   volume as `Musics`.
3. Reject empty, oversized, missing-audio, or wrong-codec output.
4. Move the verified replacement into `Musics` under a collision-safe name.
5. Atomically update metadata so the same `libraryId` points at the replacement
   file while preserving title, artist, album, external ID, origin, and cover.
6. Delete the old audio file only after step 5 succeeds.
7. Persist the completed per-track job state.

If steps 1-5 fail, the staged/replacement file is cleaned up and the original
file and metadata remain authoritative. If interruption occurs after metadata
commit but before old-file deletion, resume reconciliation verifies the
replacement and finishes only the pending old-file cleanup. Cover artwork is
not deleted as part of codec migration.

Metadata writes themselves become atomic. The migration job never calls the
normal remove-track path, because that path intentionally detaches likes and
playlist membership.

## Failure Handling

Operational errors are normalized into short user-safe messages such as source
unavailable, download timeout, expected codec missing, replacement invalid, or
filesystem update failed. Raw command output and local paths are not shown in
the UI.

One failed track does not stop the job. It is appended to the failure list and
the next track proceeds. Retry reuses the same `libraryId` and original file;
it never retries a replacement already committed successfully.

Starting a new migration while one is active returns a conflict response.
Invalid codec, malformed retry ID, missing source metadata, and corrupted job
state have explicit errors. A corrupted job file must not trigger any deletion.

## Testing and Verification

Implementation follows red-green-refactor. Tests cover:

- preference validation, persistence, and AAC default;
- exact codec selectors and invalid query/body rejection;
- format cache separation and stale-response protection;
- stable `libraryId` assignment and filename-ID remapping;
- preservation of likes and playlist membership, including duplicate external
  downloads with distinct `libraryId` values;
- future-download-only choice causing zero migration file operations;
- manual/untracked files being excluded;
- already-target-codec files being skipped;
- successful per-track replacement and old-file deletion order;
- failure before metadata commit preserving the original file;
- interruption after metadata commit resuming old-file cleanup safely;
- persisted progress recovery after a simulated process/module restart;
- conflict handling for a second active job;
- failed-song list and retry-only-failures behavior.

Filesystem tests use an isolated temporary library, never the user's `Musics`
directory. External download behavior is verified separately by downloading one
known public sample into a temporary directory as AAC and Opus and checking the
actual codec. Browser QA verifies the three dialog choices, updated badges,
progress accessibility, reload recovery, manual-file note, failure list, retry,
and preserved likes/playlists. Final checks are focused tests, TypeScript,
ESLint, production build, targeted browser QA, and `git diff --check`.

No automated verification run is allowed to start a migration against the
user's real library.
