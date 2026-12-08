import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  matchesAudioFormat,
  type AudioFormat,
} from "./audio-format";
import {
  ensureTrackLibraryIds,
  isMetaEntry,
  readTrackMetaRaw,
  withTrackMetaLock,
  writeTrackMeta,
} from "./track-meta";
import { acquireFileLock, releaseFileLock, withFileLock } from "./file-lock";

export const CODEC_MIGRATION_FILE = ".turkify-codec-migration.json";

const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".aac",
  ".opus",
  ".ogg",
  ".oga",
  ".webm",
  ".wav",
  ".flac",
]);
const MIN_REPLACEMENT_BYTES = 1_024;
const MAX_REPLACEMENT_BYTES = 80 * 1024 * 1024;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;

/** A single path component; separators, traversal and control bytes are rejected. */
function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_PATTERN.test(value);
}

function isSafeFileName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes(":") &&
    !/[\x00-\x1F\x7F]/.test(value) &&
    path.basename(value) === value
  );
}

export type CodecMigrationTrackState =
  | "pending"
  | "downloading"
  | "replacement_ready"
  | "metadata_committed"
  | "completed"
  | "skipped"
  | "failed";

export interface CodecMigrationFailure {
  libraryId: string;
  title: string;
  code:
    | "download_failed"
    | "invalid_replacement"
    | "metadata_failed"
    | "cleanup_failed";
  message: string;
}

export interface CodecMigrationTrack {
  libraryId: string;
  title: string;
  origin: "spotify" | "youtube" | "instagram";
  externalId: string;
  oldFileName: string;
  replacementFileName?: string;
  state: CodecMigrationTrackState;
  error?: CodecMigrationFailure;
}

export interface CodecMigrationJob {
  version: 1;
  id: string;
  format: AudioFormat;
  state: "running" | "completed";
  createdAt: number;
  updatedAt: number;
  manualCount: number;
  tracks: CodecMigrationTrack[];
  total: number;
  completed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  percent: number;
  currentTitle?: string;
  failures: CodecMigrationFailure[];
}

interface CodecMigrationDependencies {
  musicsDir: string;
  download(input: {
    origin: "spotify" | "youtube" | "instagram";
    externalId: string;
    title: string;
    format: AudioFormat;
    outputDir: string;
  }): Promise<string>;
  inspect(filePath: string): Promise<{ codec: string; ext: string }>;
  embedCover?(audioPath: string, coverPath: string): Promise<string>;
  makeId?: () => string;
  now?: () => number;
}

export class MigrationConflictError extends Error {
  constructor() {
    super("Başka bir format dönüştürme işlemi zaten devam ediyor.");
    this.name = "MigrationConflictError";
  }
}

export class InvalidMigrationStateError extends Error {
  constructor() {
    super("Format dönüştürme kaydı okunamadı.");
    this.name = "InvalidMigrationStateError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAudioFile(fileName: string): boolean {
  return AUDIO_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

function isTerminal(state: CodecMigrationTrackState): boolean {
  return state === "completed" || state === "skipped" || state === "failed";
}

function isMetadataCommitted(track: CodecMigrationTrack): boolean {
  return track.state === "metadata_committed";
}

function withProgress(job: CodecMigrationJob): CodecMigrationJob {
  const completed = job.tracks.filter((track) => isTerminal(track.state)).length;
  const succeeded = job.tracks.filter((track) => track.state === "completed").length;
  const skipped = job.tracks.filter((track) => track.state === "skipped").length;
  const failures = job.tracks
    .map((track) => track.error)
    .filter((failure): failure is CodecMigrationFailure => Boolean(failure));
  const total = job.tracks.length;
  return {
    ...job,
    total,
    completed,
    succeeded,
    skipped,
    failed: failures.length,
    percent: total === 0 ? 100 : Math.floor((completed / total) * 100),
    failures,
  };
}

function normalizeJob(value: unknown): CodecMigrationJob {
  if (!isRecord(value) || value.version !== 1) throw new InvalidMigrationStateError();
  if (!isSafeId(value.id) || (value.format !== "aac" && value.format !== "opus")) {
    throw new InvalidMigrationStateError();
  }
  if (value.state !== "running" && value.state !== "completed") {
    throw new InvalidMigrationStateError();
  }
  if (!Array.isArray(value.tracks)) throw new InvalidMigrationStateError();

  const tracks: CodecMigrationTrack[] = value.tracks.map((item) => {
    if (!isRecord(item)) throw new InvalidMigrationStateError();
    const validState = [
      "pending",
      "downloading",
      "replacement_ready",
      "metadata_committed",
      "completed",
      "skipped",
      "failed",
    ].includes(String(item.state));
    if (
      !isSafeId(item.libraryId) ||
      typeof item.title !== "string" ||
      (item.origin !== "spotify" && item.origin !== "youtube" && item.origin !== "instagram") ||
      typeof item.externalId !== "string" ||
      !isSafeFileName(item.oldFileName) ||
      !validState
    ) {
      throw new InvalidMigrationStateError();
    }
    if (
      item.replacementFileName !== undefined &&
      !isSafeFileName(item.replacementFileName)
    ) {
      throw new InvalidMigrationStateError();
    }
    return item as unknown as CodecMigrationTrack;
  });

  const createdAt = typeof value.createdAt === "number" ? value.createdAt : 0;
  const updatedAt = typeof value.updatedAt === "number" ? value.updatedAt : createdAt;
  const manualCount =
    typeof value.manualCount === "number" && value.manualCount >= 0
      ? Math.floor(value.manualCount)
      : 0;
  return withProgress({
    version: 1,
    id: value.id,
    format: value.format,
    state: value.state,
    createdAt,
    updatedAt,
    manualCount,
    tracks,
    total: 0,
    completed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    percent: 0,
    currentTitle: typeof value.currentTitle === "string" ? value.currentTitle : undefined,
    failures: [],
  });
}

function safeFailure(
  track: CodecMigrationTrack,
  code: CodecMigrationFailure["code"],
): CodecMigrationFailure {
  const messages: Record<CodecMigrationFailure["code"], string> = {
    download_failed: "Kaynak indirilemedi.",
    invalid_replacement: "İndirilen yeni dosya doğrulanamadı.",
    metadata_failed: "Şarkı bilgileri güvenli biçimde güncellenemedi.",
    cleanup_failed: "Eski dosya güvenli biçimde kaldırılamadı.",
  };
  return { libraryId: track.libraryId, title: track.title, code, message: messages[code] };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function assertInside(parentDir: string, childPath: string): void {
  const parent = path.resolve(parentDir);
  const child = path.resolve(childPath);
  if (child !== parent && !child.startsWith(`${parent}${path.sep}`)) {
    throw new Error("path escaped allowed directory");
  }
}

function safeMusicsChild(musicsDir: string, fileName: string): string {
  if (!isSafeFileName(fileName)) throw new Error("unsafe file name");
  const root = path.resolve(musicsDir);
  const child = path.resolve(root, fileName);
  assertInside(root, child);
  return child;
}

function stagingDirFor(musicsDir: string, jobId: string, libraryId?: string): string {
  if (!isSafeId(jobId) || (libraryId !== undefined && !isSafeId(libraryId))) {
    throw new InvalidMigrationStateError();
  }
  const root = path.resolve(musicsDir, ".turkify-codec-staging");
  const dir = libraryId === undefined
    ? path.resolve(root, jobId)
    : path.resolve(root, jobId, libraryId);
  assertInside(root, dir);
  return dir;
}

async function replacementIsValid(
  musicsDir: string,
  fileName: string,
  format: AudioFormat,
  inspect: (filePath: string) => Promise<{ codec: string; ext: string }>,
): Promise<boolean> {
  let candidate: string;
  try {
    candidate = safeMusicsChild(musicsDir, fileName);
  } catch {
    return false;
  }
  try {
    const stat = await fs.lstat(candidate);
    if (
      !stat.isFile() ||
      stat.size < MIN_REPLACEMENT_BYTES ||
      stat.size > MAX_REPLACEMENT_BYTES
    ) {
      return false;
    }
    const rootReal = await fs.realpath(musicsDir);
    const replacementReal = await fs.realpath(candidate);
    assertInside(rootReal, replacementReal);
    const info = await inspect(candidate);
    return matchesAudioFormat(format, info.codec, info.ext);
  } catch {
    return false;
  }
}

async function chooseReplacementName(
  musicsDir: string,
  oldFileName: string,
  downloadedExtension: string,
): Promise<string> {
  const extension = downloadedExtension.startsWith(".")
    ? downloadedExtension.toLowerCase()
    : `.${downloadedExtension.toLowerCase()}`;
  const stem = path.basename(oldFileName, path.extname(oldFileName));
  for (let index = 0; index < 10_000; index += 1) {
    const suffix = index === 0 ? "" : ` (${index + 1})`;
    const candidate = `${stem}${suffix}${extension}`;
    if (candidate === oldFileName) continue;
    if (!(await exists(path.join(musicsDir, candidate)))) return candidate;
  }
  throw new Error("replacement name unavailable");
}

function errorCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

/**
 * Publishes `source` at `target` only if nothing is there yet. A hard link
 * claims the name atomically (EEXIST when taken); the exclusive copy is the
 * fallback for file systems without links. A plain rename would silently
 * replace a file that appeared after the name was chosen.
 */
async function publishNoReplace(source: string, target: string): Promise<void> {
  try {
    await fs.link(source, target);
    return;
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") throw error;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EOPNOTSUPP" && code !== "ENOTSUP") {
      throw error;
    }
  }
  try {
    await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    // Only a copy this call created may be removed; EEXIST means the file
    // belongs to someone else.
    if (errorCode(error) !== "EEXIST") await fs.unlink(target).catch(() => undefined);
    throw error;
  }
}

export function createCodecMigrationService(deps: CodecMigrationDependencies) {
  const now = deps.now ?? Date.now;
  const makeId = deps.makeId ?? randomUUID;
  const jobPath = path.join(deps.musicsDir, CODEC_MIGRATION_FILE);

  async function save(job: CodecMigrationJob): Promise<CodecMigrationJob> {
    const normalized = withProgress({ ...job, updatedAt: now() });
    const temporary = `${jobPath}.tmp-${process.pid}-${randomUUID()}`;
    await fs.mkdir(deps.musicsDir, { recursive: true });
    try {
      await fs.writeFile(temporary, JSON.stringify(normalized), "utf8");
      await fs.rename(temporary, jobPath);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
    return normalized;
  }

  async function getStatus(): Promise<CodecMigrationJob | null> {
    try {
      return normalizeJob(JSON.parse(await fs.readFile(jobPath, "utf8")));
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return null;
      if (error instanceof InvalidMigrationStateError) throw error;
      throw new InvalidMigrationStateError();
    }
  }

  async function start(format: AudioFormat): Promise<CodecMigrationJob> {
    return withFileLock(jobPath, "node", async () => {
      const existing = await getStatus();
      if (existing?.state === "running") throw new MigrationConflictError();

    const meta = await ensureTrackLibraryIds(deps.musicsDir);
    const directoryEntries = await fs.readdir(deps.musicsDir, { withFileTypes: true });
    const audioFiles = directoryEntries
      .filter((entry) => entry.isFile() && isAudioFile(entry.name))
      .map((entry) => entry.name);
    const audioFileSet = new Set(audioFiles);
    const tracks: CodecMigrationTrack[] = [];

    for (const [fileName, entry] of Object.entries(meta)) {
      if (!audioFileSet.has(fileName)) continue;
      // A video podcast shares the `.webm` extension with an audio download,
      // and its record is the only thing that tells them apart. Migrating one
      // would replace the picture with an audio-only file, so it stays put.
      if (entry.videoHeight) continue;
      if (!entry.libraryId || !isSafeId(entry.libraryId) || !entry.origin || !entry.externalId) continue;
      tracks.push({
        libraryId: entry.libraryId,
        title: entry.title,
        origin: entry.origin,
        externalId: entry.externalId,
        oldFileName: fileName,
        state: "pending",
      });
    }

    const jobId = makeId();
    if (!isSafeId(jobId)) throw new InvalidMigrationStateError();
    const job = withProgress({
      version: 1,
      id: jobId,
      format,
      state: "running",
      createdAt: now(),
      updatedAt: now(),
      manualCount: Math.max(0, audioFiles.length - tracks.length),
      tracks,
      total: 0,
      completed: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      percent: 0,
      failures: [],
    });
    return save(job);
    });
  }

  async function failTrack(
    job: CodecMigrationJob,
    track: CodecMigrationTrack,
    code: CodecMigrationFailure["code"],
  ): Promise<CodecMigrationJob> {
    track.state = "failed";
    track.error = safeFailure(track, code);
    job.currentTitle = undefined;
    return save(job);
  }

  async function finishMetadataCommitted(
    job: CodecMigrationJob,
    track: CodecMigrationTrack,
  ): Promise<CodecMigrationJob> {
    const replacementName = track.replacementFileName;
    if (!replacementName) return failTrack(job, track, "metadata_failed");
    if (!isSafeFileName(replacementName) || replacementName === track.oldFileName) {
      return failTrack(job, track, "invalid_replacement");
    }
    const { record: committedMeta } = await readTrackMetaRaw(deps.musicsDir);
    const committedRaw: unknown = committedMeta[replacementName];
    if (!isMetaEntry(committedRaw) || committedRaw.libraryId !== track.libraryId) {
      return failTrack(job, track, "metadata_failed");
    }
    // Y-27: metadata can outlive the replacement (crash, sync client, manual
    // delete). Re-stat and re-validate immediately before removing the old
    // audio; a missing/invalid replacement must never cost the user both files.
    if (
      !(await replacementIsValid(
        deps.musicsDir,
        replacementName,
        job.format,
        deps.inspect,
      ))
    ) {
      return failTrack(job, track, "invalid_replacement");
    }
    let oldPath: string;
    try {
      oldPath = safeMusicsChild(deps.musicsDir, track.oldFileName);
    } catch {
      return failTrack(job, track, "invalid_replacement");
    }
    try {
      await fs.unlink(oldPath);
    } catch (error) {
      if (!(isRecord(error) && error.code === "ENOENT")) {
        return failTrack(job, track, "cleanup_failed");
      }
    }
    track.state = "completed";
    track.error = undefined;
    job.currentTitle = undefined;
    return save(job);
  }

  async function commitReplacement(
    job: CodecMigrationJob,
    track: CodecMigrationTrack,
  ): Promise<CodecMigrationJob> {
    if (!track.replacementFileName || !isSafeFileName(track.replacementFileName)) {
      return failTrack(job, track, "metadata_failed");
    }

    const replacementPath = safeMusicsChild(deps.musicsDir, track.replacementFileName);
    if (
      !(await replacementIsValid(
        deps.musicsDir,
        track.replacementFileName,
        job.format,
        deps.inspect,
      ))
    ) {
      await fs.unlink(replacementPath).catch(() => undefined);
      track.replacementFileName = undefined;
      return failTrack(job, track, "invalid_replacement");
    }

    const replacementFileName = track.replacementFileName;
    // One locked pass: a list read's cleanup must not write between this
    // read and the write below, or the renamed record would be lost.
    const committed = await withTrackMetaLock(async (): Promise<boolean> => {
      const { ok, record: meta } = await readTrackMetaRaw(deps.musicsDir);
      if (!ok) return false;
      const replacementRaw = meta[replacementFileName];
      const replacementEntry = isMetaEntry(replacementRaw) ? replacementRaw : undefined;
      if (replacementEntry?.libraryId === track.libraryId) return true;

      const oldRaw: unknown = meta[track.oldFileName];
      const oldEntry = isMetaEntry(oldRaw) ? oldRaw : undefined;
      if (!oldEntry || oldEntry.libraryId !== track.libraryId) return false;

      const updatedMeta = {
        ...meta,
        [replacementFileName]: {
          ...oldEntry,
          previousFileNames: Array.from(
            new Set([...(oldEntry.previousFileNames ?? []), track.oldFileName]),
          ),
          updatedAt: now(),
        },
      };
      delete updatedMeta[track.oldFileName];
      try {
        await writeTrackMeta(updatedMeta, deps.musicsDir);
      } catch {
        return false;
      }
      return true;
    }, deps.musicsDir);
    if (!committed) {
      await fs.unlink(replacementPath).catch(() => undefined);
      track.replacementFileName = undefined;
      return failTrack(job, track, "metadata_failed");
    }

    // Once metadata commits, the replacement is the master copy. If a later
    // state write blows up, restart recognizes this stage from metadata.
    track.state = "metadata_committed";
    return save(job);
  }

  async function processTrack(
    job: CodecMigrationJob,
    track: CodecMigrationTrack,
  ): Promise<CodecMigrationJob> {
    if (track.state === "metadata_committed") {
      return finishMetadataCommitted(job, track);
    }
    if (track.state === "replacement_ready") {
      job = await commitReplacement(job, track);
      return isMetadataCommitted(track)
        ? finishMetadataCommitted(job, track)
        : job;
    }

    // The track list was captured when the migration started; the user may
    // have removed a song from the library since, and its record goes with the
    // file. Committing would refuse the rename anyway, but only after a full
    // download. Checking the record up front skips a removed song instead of
    // re-downloading it. An unreadable info file is not evidence of removal,
    // so the track is left to the normal path.
    const { ok: libraryReadable, record: currentMeta } = await readTrackMetaRaw(deps.musicsDir);
    if (libraryReadable && track.replacementFileName) {
      // The metadata already moved to the replacement (its state write was
      // lost, or a retry reset the track). The replacement is the master copy
      // now: finish the cleanup instead of skipping or re-downloading.
      const committedRaw: unknown = Object.hasOwn(currentMeta, track.replacementFileName)
        ? currentMeta[track.replacementFileName]
        : undefined;
      if (isMetaEntry(committedRaw) && committedRaw.libraryId === track.libraryId) {
        track.state = "metadata_committed";
        track.error = undefined;
        return finishMetadataCommitted(job, track);
      }
    }
    if (libraryReadable) {
      const currentRaw: unknown = currentMeta[track.oldFileName];
      const currentEntry = isMetaEntry(currentRaw) ? currentRaw : undefined;
      if (!currentEntry || currentEntry.libraryId !== track.libraryId) {
        track.state = "skipped";
        track.error = undefined;
        job.currentTitle = undefined;
        return save(job);
      }
    }

    const oldPath = safeMusicsChild(deps.musicsDir, track.oldFileName);
    try {
      const oldInfo = await deps.inspect(oldPath);
      if (matchesAudioFormat(job.format, oldInfo.codec, oldInfo.ext)) {
        track.state = "skipped";
        track.error = undefined;
        job.currentTitle = undefined;
        return save(job);
      }
    } catch {
      return failTrack(job, track, "invalid_replacement");
    }

    const stagingDir = stagingDirFor(deps.musicsDir, job.id, track.libraryId);

    // Crash recovery: a previous attempt may have moved the replacement into
    // the main folder but died before `replacement_ready` was written. When
    // the name is on the job, verify the file; continue without re-downloading
    // when valid. An invalid or missing file is safely ignored (never deleted,
    // it might be the user's) and a fresh download runs.
    if (track.replacementFileName) {
      const recovered = await replacementIsValid(
        deps.musicsDir,
        track.replacementFileName,
        job.format,
        deps.inspect,
      );
      if (recovered) {
        track.state = "replacement_ready";
        job.currentTitle = track.title;
        job = await save(job);
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        job = await commitReplacement(job, track);
        return isMetadataCommitted(track) ? finishMetadataCommitted(job, track) : job;
      }
      track.replacementFileName = undefined;
    }

    track.state = "downloading";
    track.error = undefined;
    job.currentTitle = track.title;
    job = await save(job);

    let downloadedPath: string;
    try {
      // Start staging clean: a leftover file from a half-done attempt must not
      // mismatch the post-download search (findAudio).
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.mkdir(stagingDir, { recursive: true });
      downloadedPath = await deps.download({
        origin: track.origin,
        externalId: track.externalId,
        title: track.title,
        format: job.format,
        outputDir: stagingDir,
      });
      assertInside(stagingDir, downloadedPath);
    } catch {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      return failTrack(job, track, "download_failed");
    }

    let moved = false;
    try {
      if (job.format === "aac" && deps.embedCover) {
        const { record } = await readTrackMetaRaw(deps.musicsDir);
        const rawMeta: unknown = record[track.oldFileName];
        if (isMetaEntry(rawMeta) && rawMeta.coverFile) {
          const coverPath = path.join(deps.musicsDir, rawMeta.coverFile);
          const coverExists = await fs
            .stat(coverPath)
            .then((stat) => stat.isFile())
            .catch(() => false);
          if (coverExists) {
            downloadedPath = await deps.embedCover(downloadedPath, coverPath);
            assertInside(stagingDir, downloadedPath);
          }
        }
      }
      const stat = await fs.stat(downloadedPath);
      const info = await deps.inspect(downloadedPath);
      if (
        !stat.isFile() ||
        stat.size < MIN_REPLACEMENT_BYTES ||
        stat.size > MAX_REPLACEMENT_BYTES ||
        !matchesAudioFormat(job.format, info.codec, info.ext)
      ) {
        throw new Error("invalid replacement");
      }
      for (let attempt = 0; attempt < 64 && !moved; attempt += 1) {
        const replacementName = await chooseReplacementName(
          deps.musicsDir,
          track.oldFileName,
          info.ext,
        );
        // Intent hits disk first: on a crash between publish and
        // `replacement_ready`, restart claims the file via this name on the
        // job (recovery above). State deliberately stays `downloading`.
        track.replacementFileName = replacementName;
        job = await save(job);
        try {
          await publishNoReplace(downloadedPath, safeMusicsChild(deps.musicsDir, replacementName));
          moved = true;
        } catch (error) {
          // Someone else took the name between the check and the claim:
          // their file is left alone and the next free name is tried.
          if (errorCode(error) !== "EEXIST") throw error;
          track.replacementFileName = undefined;
        }
      }
      if (!moved) throw new Error("replacement name unavailable");
      track.state = "replacement_ready";
      job = await save(job);
    } catch {
      // Nothing this attempt did not create is ever removed: a failed claim
      // leaves no file, and a published replacement whose save blew up stays
      // for recovery to find.
      if (!moved) track.replacementFileName = undefined;
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      return failTrack(job, track, "invalid_replacement");
    }

    job = await commitReplacement(job, track);
    if (!isMetadataCommitted(track)) return job;

    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    return finishMetadataCommitted(job, track);
  }

  async function finish(id?: string): Promise<CodecMigrationJob | null> {
    let job = await getStatus();
    if (!job) return null;
    if (id && job.id !== id) return null;
    job.state = "completed";
    job.currentTitle = undefined;
    job = await save(job);
    await fs
      .rm(stagingDirFor(deps.musicsDir, job.id), {
        recursive: true,
        force: true,
      })
      .catch(() => undefined);
    return job;
  }

  async function run(id: string): Promise<CodecMigrationJob> {
    const initial = await getStatus();
    if (!initial || initial.id !== id) throw new InvalidMigrationStateError();

    // Cross-process single-flight: two runners must never work the same job
    // and race replacement rename/delete. A contender returns the current
    // snapshot instead of queueing a second run.
    const runLock = await acquireFileLock(
      path.join(deps.musicsDir, `${CODEC_MIGRATION_FILE}.run`),
      "node",
      0,
    ).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "FILE_LOCK_TIMEOUT") return null;
      throw error;
    });
    if (!runLock) return initial;

    try {
      let job = await getStatus();
      if (!job || job.id !== id) throw new InvalidMigrationStateError();
      try {
        for (const track of job.tracks) {
          if (isTerminal(track.state)) continue;
          try {
            job = await processTrack(job, track);
          } catch (trackError) {
            console.error("Track migration failed", trackError);
            // After the metadata commit the replacement is the master copy;
            // `cleanup_failed` makes a retry resume at that stage instead of
            // starting over as a fresh download.
            job = await failTrack(
              job,
              track,
              isMetadataCommitted(track) ? "cleanup_failed" : "download_failed",
            );
          }
        }
      } finally {
        job = (await finish(id)) ?? job;
      }
      return job;
    } finally {
      await releaseFileLock(runLock);
    }
  }

  async function retry(id: string): Promise<CodecMigrationJob> {
    let job = await getStatus();
    if (!job || job.id !== id) throw new InvalidMigrationStateError();
    // Retry on a running job is rejected at service level so it never races
    // the active run loop. The UI already blocks it; this is the second gate.
    // A finished job (state completed) is always retryable.
    if (job.state === "running") throw new MigrationConflictError();
    for (const track of job.tracks) {
      if (track.state !== "failed") continue;
      track.state = track.error?.code === "cleanup_failed" ? "metadata_committed" : "pending";
      track.error = undefined;
    }
    job.state = "running";
    job.currentTitle = undefined;
    job = await save(job);
    return job;
  }

  async function dismiss(id: string): Promise<null> {
    const job = await getStatus();
    if (!job || job.id !== id) throw new InvalidMigrationStateError();
    // Dismiss is rejected so a running job never dangles; half-done files stay
    // the active run loop's responsibility.
    if (job.state === "running") throw new MigrationConflictError();
    // Closing a finished summary: only the job's own staging folder is
    // cleaned, user files untouched.
    await fs
      .rm(stagingDirFor(deps.musicsDir, job.id), {
        recursive: true,
        force: true,
      })
      .catch(() => undefined);
    await fs.unlink(jobPath).catch(() => undefined);
    return null;
  }

  return { start, run, retry, dismiss, finish, getStatus };
}

/** A finished job record bridges the ids missing from old-version metadata. */
export async function readCodecMigrationLegacyNames(
  musicsDir: string,
): Promise<Record<string, string[]>> {
  try {
    const job = normalizeJob(
      JSON.parse(await fs.readFile(path.join(musicsDir, CODEC_MIGRATION_FILE), "utf8")),
    );
    // Null prototype: a library id such as `constructor` or `__proto__` must
    // never resolve to an inherited Object member.
    const result = Object.create(null) as Record<string, string[]>;
    for (const track of job.tracks) {
      if (track.state !== "completed" && track.state !== "metadata_committed") continue;
      result[track.libraryId] = Array.from(
        new Set([...legacyNamesFor(result, track.libraryId), track.oldFileName]),
      );
    }
    return result;
  } catch {
    return Object.create(null) as Record<string, string[]>;
  }
}

/** Own-property lookup into a legacy-name map; inherited keys never match. */
export function legacyNamesFor(
  names: Record<string, string[]>,
  libraryId: string,
): string[] {
  if (!Object.hasOwn(names, libraryId)) return [];
  const value = names[libraryId];
  return Array.isArray(value) ? value : [];
}
