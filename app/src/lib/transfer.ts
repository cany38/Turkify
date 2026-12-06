import fs from "node:fs/promises";
import { constants as fsConstants, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { readTrackMeta, removeTrackMetaEntry, saveTrackMetaEntry, updateTrackMetaEntry, type TrackMetaEntry } from "./track-meta";
import { readLibraryFile, withLibraryLock, writeLibraryFile } from "./library-store";
import { stableDownloadTrackId } from "./library-identity";
import { API_CLIENT_HEADER, API_CLIENT_VALUE } from "./host-access";
import { withFileLock } from "./file-lock";

/**
 * Pulling music from the main device onto this one.
 *
 * This runs server to server: the sub device's own Turkify asks the main
 * device for its track list and writes the missing files straight into its
 * `Musics` folder. Nothing passes through a browser, so there is no memory
 * limit, no tab to keep open and no CORS in the way.
 *
 * Once a file is here, this device plays it with the main device switched
 * off - which is the whole point of the exercise.
 */

export interface RemoteTrack {
  fileName: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  /** The source's cover image, served from the same Musics folder. */
  coverFile?: string;
  /** `youtube-<id>` / `spotify-<id>`; greys out the Download button later. */
  externalId?: string;
  origin?: "spotify" | "youtube";
  /**
   * The source's permanent id for this track. Copied verbatim on purpose: the
   * library derives a track id from it, so a like or a playlist entry on the
   * source names the same song here.
   */
  libraryId?: string;
}

export interface TransferJob {
  id: string;
  deviceUrl: string;
  state: "running" | "done" | "error" | "cancelled";
  total: number;
  copied: number;
  skipped: number;
  failed: number;
  currentFile: string | null;
  error: string | null;
  /** Why the most recent track failed; a count alone never said what broke. */
  lastError?: string | null;
  /** True once the source's likes and lists were folded into this device's. */
  libraryMerged?: boolean;
  /** Why the bookkeeping did not come across, when the songs still did. */
  syncError?: string | null;
  /** Whether the source had keys and audio settings staged to hand over. */
  settingsState?: "pulled" | "not_staged" | "error";
  settingsError?: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/** Audio and video files; the main device also keeps covers and bookkeeping files. */
const ALLOWED_EXT = new Set([
  ".mp3",
  ".m4a",
  ".opus",
  ".ogg",
  ".oga",
  ".webm",
  ".wav",
  ".flac",
  ".aac",
  ".mp4",
  ".m4v",
  ".mkv",
  ".mov",
]);

/** Audio road cap; the phone's IndexedDB store refuses anything larger anyway. */
const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** Video podcasts run far larger; the download route itself allows up to 4 GB. */
const MAX_VIDEO_FILE_BYTES = 4096 * 1024 * 1024;

const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".webm", ".mkv", ".mov"]);

/** The per-file cap that applies to this name: a video is allowed its size. */
function maxBytesFor(fileName: string): number {
  return VIDEO_EXTENSIONS.has(path.extname(fileName).toLowerCase()) ? MAX_VIDEO_FILE_BYTES : MAX_FILE_BYTES;
}

/**
 * Writes a response body straight into `target`, refusing anything past
 * `maxBytes`.
 *
 * The body arrives as a web stream, so it is piped chunk by chunk instead of
 * being buffered whole: a 1080p podcast easily passes 500 MB, and holding
 * that twice in memory (arrayBuffer plus Buffer.from) is how a pull of a
 * large video used to die. The cap is enforced while the bytes land, not
 * after the fact.
 */
async function writeResponseToFile(response: Response, target: string, maxBytes: number): Promise<void> {
  const body = response.body;
  if (!body) throw new Error("Bos dosya.");
  const stream = createWriteStream(target);
  // A write failure (disk full, locked file, folder gone) destroys the
  // stream and emits 'error'. Without a listener that is an uncaught event,
  // and the 'drain' wait below never settles, so the transfer hangs forever.
  let streamError: Error | null = null;
  stream.on("error", (err) => {
    streamError = err instanceof Error ? err : new Error(String(err));
  });
  let written = 0;
  try {
    for await (const chunk of Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])) {
      const buffer = chunk as Buffer;
      written += buffer.byteLength;
      if (written > maxBytes) throw new Error("Dosya cok buyuk.");
      if (streamError) throw streamError;
      if (!stream.write(buffer)) {
        await new Promise<void>((resolve, reject) => {
          stream.once("drain", resolve);
          stream.once("error", reject);
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      stream.end(() => resolve());
      stream.once("error", reject);
    });
    if (streamError) throw streamError;
  } catch (error) {
    stream.destroy();
    throw error;
  }
  if (written === 0) throw new Error("Bos dosya.");
}

/**
 * A remote file name may not escape the Musics folder or hide as a dotfile.
 * The name comes from another machine, so it is treated as untrusted input
 * even though that machine is one the user paired with.
 */
export function safeTransferName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (trimmed.startsWith(".")) return null;
  // Reject any path structure outright rather than trying to strip it.
  if (/[\\/]/.test(trimmed) || trimmed.includes("\0")) return null;
  if (trimmed === "." || trimmed === "..") return null;
  const ext = path.extname(trimmed).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) return null;
  return trimmed;
}

/**
 * How many copies in a row may fail before the whole transfer gives up.
 *
 * A single unreadable track must not end a thousand-song run, so one failure
 * is never fatal. But a source that has gone - a phone off Wi-Fi, a laptop
 * asleep - fails every remaining track in turn, and the job used to sit at
 * "copying" working through hundreds of doomed songs in silence. Five in a
 * row is well past any plausible run of individually broken files.
 */
const MAX_CONSECUTIVE_FAILURES = 5;

/** Long enough to be sure, short enough that a dead source is noticed at once. */
const REACHABILITY_TIMEOUT_MS = 4000;

/**
 * The likes, lists and settings requests after the copy. A source that went
 * quiet must not leave the job at "running" with every song already here.
 */
const BOOKKEEPING_TIMEOUT_MS = 20_000;

/**
 * Whether the source is still answering at all.
 *
 * Asked after a failed copy, to tell "this one track is broken" from "the
 * device is gone" - the two need opposite responses and look identical from a
 * single failed request. Any HTTP reply counts, including a refusal: it still
 * proves something is listening. Only a transport failure means gone.
 */
async function stillReachable(
  deviceUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${deviceUrl}/api/server`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(REACHABILITY_TIMEOUT_MS)]),
    });
    void response.body?.cancel().catch(() => undefined);
    return response.status >= 0;
  } catch {
    return false;
  }
}

/** Marks a file that is still being written; never an audio extension. */
export const PART_SUFFIX = ".part-";

/**
 * The staging name a half-written file is given.
 *
 * `<target>.part-<pid>-<uuid>`, and the sweep below matches that whole shape
 * rather than the `.part-` text inside it: a song called `part-anisi.mp3` or
 * `2-part.mp3` is a real track the library plays, and deleting it here would
 * be silent data loss.
 */
function partialName(target: string): string {
  return `${target}${PART_SUFFIX}${process.pid}-${randomUUID()}`;
}

/** Exactly what `partialName` writes, anchored to the end of the file name. */
const PARTIAL_NAME = /\.part-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Publishes `temporary` under `target` only when `target` does not exist.
 *
 * `fs.rename` replaces an existing destination on POSIX and can do so on
 * Windows too, which silently destroys a file created after the transfer
 * snapshot. A hard link is the atomic no-replace claim; the exclusive copy is
 * the cross-device fallback. The temporary is removed only after the claim.
 */
async function publishNoReplace(temporary: string, target: string): Promise<boolean> {
  try {
    await fs.link(temporary, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EOPNOTSUPP" && code !== "ENOTSUP") {
      throw error;
    }
    try {
      await fs.copyFile(temporary, target, fsConstants.COPYFILE_EXCL);
    } catch (copyError) {
      if ((copyError as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw copyError;
    }
  }
  await fs.unlink(temporary).catch(() => undefined);
  return true;
}

/**
 * Clears staging files an interrupted run left behind.
 *
 * A process that is killed mid-copy cannot delete its own temporary, so the
 * bytes that had landed stay on disk. Nothing plays them - the library reads
 * audio extensions only, and `.part-…` is not one - but they are dead weight,
 * and on a second machine the user is copying to precisely because space
 * matters. Swept at the start of a run rather than at the end of the failed
 * one, which by definition never got the chance.
 *
 * Only a name this module itself could have written is removed. A substring
 * search for `.part-` is not enough: the user's own files may well carry that
 * text, and one of those deleted per transfer is a song gone for good.
 */
export async function sweepPartials(musicsDir: string): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(musicsDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!PARTIAL_NAME.test(name)) continue;
    try {
      await fs.unlink(path.join(musicsDir, name));
      removed += 1;
    } catch {
      // Held open by something else; the next run tries again.
    }
  }
  return removed;
}

/** Cover images ride the same endpoint; the same jailing rules apply. */
const ALLOWED_IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp"]);

export function safeCoverName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (trimmed.startsWith(".")) return null;
  // Reject any path structure outright rather than trying to strip it.
  if (/[\\/]/.test(trimmed) || trimmed.includes("\0")) return null;
  return ALLOWED_IMAGE_EXT.has(path.extname(trimmed).toLowerCase()) ? trimmed : null;
}

/** `youtube-<id>` / `spotify-<id>` only; anything else is not an id we know. */
export function safeExternalId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  return /^(youtube|spotify)-[A-Za-z0-9_.-]{1,160}$/.test(trimmed) ? trimmed : null;
}

/** The source's permanent track id: an opaque token, never a path. */
export function safeLibraryId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : null;
}

/** Names already on this device, so the same track is not fetched twice. */
export async function localFileNames(musicsDir: string): Promise<Set<string>> {
  try {
    const entries = await fs.readdir(musicsDir, { withFileTypes: true });
    return new Set(
      entries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

/**
 * Which of the remote tracks this device still needs.
 *
 * Comparison is by file name first: the main device names a file from its title and
 * artist, so the same download lands under the same name on both machines.
 * Track ids cannot be used - they are random per machine.
 * `localExternalIds` is the cross-platform fallback: Windows names by
 * title-artist while the APK names by random hex, so the same song never
 * shares a file name. A remote `youtube-`/`spotify-` id already present
 * locally means the song is here under another name.
 */
export function normalizeExternalIdForTransfer(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  return /^(youtube|spotify)-[A-Za-z0-9_.-]{1,160}$/.test(trimmed) ? trimmed : null;
}

export function pendingTransfers(
  remote: RemoteTrack[],
  local: Set<string>,
  localExternalIds?: ReadonlySet<string>,
): RemoteTrack[] {
  const seen = new Set<string>();
  const seenExternal = new Set<string>();
  const out: RemoteTrack[] = [];
  for (const track of remote) {
    const name = safeTransferName(track.fileName);
    if (!name) continue;
    const key = name.toLowerCase();
    const ext = normalizeExternalIdForTransfer(track.externalId);
    if (ext && localExternalIds?.has(ext)) continue;
    if (ext && seenExternal.has(ext)) continue;
    // Marked before the file name is consulted, not after: a track that is
    // here already under the song's other name still answers for it. Marking
    // it last let the twin - same external id, different file name - walk
    // through every check and download the same song a second time.
    if (ext) seenExternal.add(ext);
    if (local.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...track, fileName: name });
  }
  return out;
}

export interface TransferDeps {
  musicsDir: string;
  fetchImpl?: typeof fetch;
}

/** Shared registry so a transfer survives the request that started it. */
const jobGlobal = globalThis as typeof globalThis & {
  __turkifyTransferJobs?: Map<string, TransferJob>;
  __turkifyTransferAborts?: Map<string, AbortController>;
};
export const transferJobs = (jobGlobal.__turkifyTransferJobs ??= new Map<string, TransferJob>());
const transferAborts = (jobGlobal.__turkifyTransferAborts ??= new Map<string, AbortController>());

/**
 * Claims the single transfer slot, or returns null when one is already
 * running. Synchronous on purpose: the check and the claim must happen in one
 * turn of the event loop, or two requests arriving together both pass the
 * check and start copying the same files over each other.
 */
export function reserveTransfer(deviceUrl: string): string | null {
  for (const job of transferJobs.values()) {
    if (job.state === "running") return null;
  }
  const id = randomUUID();
  transferJobs.set(id, {
    id,
    deviceUrl,
    state: "running",
    total: 0,
    copied: 0,
    skipped: 0,
    failed: 0,
    currentFile: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  });
  return id;
}

/** Gives the slot back when the caller decides not to start after all. */
export function releaseTransfer(id: string, error: string | null = null): void {
  const job = transferJobs.get(id);
  if (!job) return;
  job.state = error ? "error" : "cancelled";
  job.error = error;
  job.finishedAt = Date.now();
  sweepFinishedJobs();
}

/** How long a finished transfer stays listable for the progress row. */
const FINISHED_JOB_TTL_MS = 10 * 60 * 1000;
/** And how many of them: the row only ever shows the newest. */
const MAX_FINISHED_JOBS = 8;

/**
 * Drops finished transfers: the map is keyed by a fresh uuid per run, so
 * without this every transfer ever started stays in memory for the life of
 * the server process.
 */
function sweepFinishedJobs(): void {
  const finished = [...transferJobs.values()].filter((job) => job.state !== "running");
  const newest = finished
    .slice()
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, MAX_FINISHED_JOBS);
  const keep = new Set(newest.map((job) => job.id));
  for (const job of finished) {
    const expired = job.finishedAt !== null && Date.now() - job.finishedAt > FINISHED_JOB_TTL_MS;
    if (expired || !keep.has(job.id)) {
      transferJobs.delete(job.id);
      transferAborts.delete(job.id);
    }
  }
}

export function runningTransfer(): TransferJob | null {
  for (const job of transferJobs.values()) {
    if (job.state === "running") return job;
  }
  return null;
}

export function cancelTransfer(id: string): boolean {
  const controller = transferAborts.get(id);
  if (!controller) {
    // Reserved but not started yet: mark it so startTransfer never begins.
    const reserved = transferJobs.get(id);
    if (reserved?.state !== "running") return false;
    releaseTransfer(id);
    return true;
  }
  controller.abort();
  return true;
}

/**
 * "HTTP 413: Dosya cok buyuk." rather than a bare status: the source says
 * why it refused, and "HTTP 404" alone sent the user guessing.
 */
async function httpError(response: Response): Promise<Error> {
  const reason = await response
    .json()
    .then((body: unknown) => (isRecordLike(body) && typeof body.error === "string" ? body.error.trim() : ""))
    .catch(() => "");
  return new Error(reason ? `HTTP ${response.status}: ${reason}` : `HTTP ${response.status}`);
}

function authHeaders(token: string | undefined): Record<string, string> {
  return {
    [API_CLIENT_HEADER]: API_CLIENT_VALUE,
    ...(token ? { Cookie: `turkify_lan=${token}` } : {}),
  };
}

/**
 * Reads the main device's track list. Anything that is not a plain object
 * with a usable file name is dropped rather than trusted.
 */
export async function fetchRemoteTracks(
  deviceUrl: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RemoteTrack[]> {
  const response = await fetchImpl(`${deviceUrl}/api/media/list`, {
    headers: authHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Ana cihaz reddetti. Cihazi eslesme adresiyle yeniden ekle."
        : `Ana cihaz listeyi vermedi (HTTP ${response.status}).`,
    );
  }
  const data: unknown = await readJsonWithinLimit(response);
  if (!Array.isArray(data)) throw new Error("Ana cihaz beklenmeyen bir liste dondu.");
  const out: RemoteTrack[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const fileName = safeTransferName(record.fileName);
    if (!fileName) continue;
    const origin = record.origin;
    out.push({
      fileName,
      title: typeof record.title === "string" ? record.title : undefined,
      artist: typeof record.artist === "string" ? record.artist : undefined,
      album: typeof record.album === "string" ? record.album : undefined,
      duration: typeof record.duration === "number" ? record.duration : undefined,
      // Kept, not dropped: a phone names its files by id and holds the real
      // title in its record, so throwing these away turns a transferred
      // library into hundreds of hex file names with no covers.
      coverFile: safeCoverName(record.coverFile) ?? undefined,
      externalId: safeExternalId(record.externalId) ?? undefined,
      origin: origin === "spotify" || origin === "youtube" ? origin : undefined,
      libraryId: safeLibraryId(record.libraryId) ?? undefined,
    });
  }
  return out;
}

/** A cover is small; a source that offers a huge one is offering something else. */
const MAX_COVER_BYTES = 5 * 1024 * 1024;

/**
 * Reads a response body up to `maxBytes`, stopping the download as soon as the
 * cap is crossed. `arrayBuffer()` would hold the whole body (and a second
 * Buffer copy) before the size check could run, so a paired source could make
 * this process allocate an unbounded image. Returns null for an empty or
 * oversized body.
 */
async function readBodyWithinLimit(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const body = response.body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  return Buffer.concat(chunks, total);
}

/** Remote JSON is useful only when bounded; a paired source is not trusted with the heap. */
const MAX_REMOTE_JSON_BYTES = 8 * 1024 * 1024;

async function readJsonWithinLimit(response: Response): Promise<unknown> {
  const buffer = await readBodyWithinLimit(response, MAX_REMOTE_JSON_BYTES);
  if (!buffer) throw new Error("Uzak yanit cok buyuk.");
  return JSON.parse(buffer.toString("utf8"));
}

/**
 * Fetches the source's cover for a track, if it has one we do not already
 * hold. Returns the name to reference, or null when the source genuinely has
 * no usable image.
 *
 * It throws when the image could not be fetched rather than merely being
 * absent, and the difference matters more than it looks. Swallowing both
 * cases meant a connection that dropped while the cover was in flight wrote a
 * record saying "this song has no cover" and then published the song. The
 * record looked complete, so the next run skipped the file entirely and the
 * art never came back - which is exactly what left the last song of an
 * interrupted transfer permanently without its picture.
 *
 * An HTTP answer, even a refusal, proves the source is there and answering;
 * only a transport failure means it is gone. So a 404 is "no such image, go
 * on without it" and a dropped connection is "hand the whole track back".
 */
async function pullCover(
  deviceUrl: string,
  token: string | undefined,
  coverFile: string,
  deps: Required<Pick<TransferDeps, "musicsDir">> & { fetchImpl: typeof fetch },
  signal: AbortSignal,
): Promise<string | null> {
  const target = path.join(deps.musicsDir, coverFile);
  try {
    const existing = await fs.stat(target);
    if (existing.isFile() && existing.size > 0) return coverFile;
  } catch {
    // Not here yet; fetch it below.
  }

  const response = await deps.fetchImpl(
    `${deviceUrl}/api/media?f=${encodeURIComponent(coverFile)}`,
    { headers: authHeaders(token), cache: "no-store", signal },
  );
  // The source answered that it has no such image. Nothing to wait for.
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw new Error(`Kapak alinamadi (HTTP ${response.status}).`);

  const buffer = await readBodyWithinLimit(response, MAX_COVER_BYTES);
  // An empty or absurd image is the source's problem, not the connection's.
  if (!buffer || buffer.byteLength === 0) return null;

  const temporary = partialName(target);
  try {
    await fs.writeFile(temporary, buffer);
    await fs.rename(temporary, target);
    return coverFile;
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Writes the source's record for a track it just handed over.
 *
 * Without this the folder fills with playable files and nothing else. That is
 * invisible when both sides are computers - a desktop names a file from its
 * title and artist, so the name carries the information - but a phone names
 * its files by id and keeps the title in its record. Pulling from one without
 * copying its records turned a library into hundreds of hex file names with
 * no artist and no art.
 *
 * `libraryId` is copied verbatim rather than minted here: the library derives
 * a track id from it, so a like or a playlist entry made on the source points
 * at the same song on this device.
 */
async function writeTransferMeta(
  track: RemoteTrack,
  coverFile: string | null,
  musicsDir: string,
): Promise<boolean> {
  const ext = path.extname(track.fileName);
  const stem = track.fileName.slice(0, track.fileName.length - ext.length);
  return saveTrackMetaEntry(
    track.fileName,
    {
      title: track.title?.trim() || stem,
      artist: track.artist?.trim() ?? "",
      album: track.album?.trim() ?? "",
      ...(track.origin ? { origin: track.origin } : {}),
      ...(coverFile ? { coverFile } : {}),
      ...(track.externalId ? { externalId: track.externalId } : {}),
      ...(track.libraryId ? { libraryId: track.libraryId } : {}),
      updatedAt: Date.now(),
    },
    musicsDir,
  );
}

/**
 * Copies one file down. Streams to a temporary name and renames on success,
 * so an interrupted transfer never leaves a half track that looks playable.
 *
 * The cover and the record are written before that rename, because the rename
 * is what publishes the track: by the time the library can see the file, it
 * already has its title and its art. A long transfer therefore fills the
 * library one finished song at a time rather than all at once at the end.
 */
async function copyOne(
  deviceUrl: string,
  token: string | undefined,
  track: RemoteTrack,
  deps: Required<Pick<TransferDeps, "musicsDir">> & { fetchImpl: typeof fetch },
  signal: AbortSignal,
): Promise<void> {
  const response = await deps.fetchImpl(
    `${deviceUrl}/api/media?f=${encodeURIComponent(track.fileName)}`,
    { headers: authHeaders(token), cache: "no-store", signal },
  );
  if (!response.ok) throw await httpError(response);
  const limit = maxBytesFor(track.fileName);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error("Dosya cok buyuk.");
  }

  await fs.mkdir(deps.musicsDir, { recursive: true });
  const target = path.join(deps.musicsDir, track.fileName);
  // Unique per attempt: a second writer on the same temporary name would
  // interleave bytes and then rename the result over the real file.
  const temporary = partialName(target);
  try {
    await writeResponseToFile(response, temporary, limit);
    const coverFile = track.coverFile
      ? await pullCover(deviceUrl, token, track.coverFile, deps, signal)
      : null;
    const previousMeta = (await readTrackMeta(deps.musicsDir))[track.fileName] ?? null;
    const metaWritten = await writeTransferMeta(track, coverFile, deps.musicsDir);
    if (!metaWritten) {
      throw new Error("Parca bilgisi yazilamadi.");
    }
    try {
      const published = await publishNoReplace(temporary, target);
      if (!published) {
        throw new Error("Dosya aktarim sirasinda olusturuldu.");
      }
    } catch (error) {
      // The record must not make the next run believe a missing audio file
      // is already here. Restore whatever record existed before this copy.
      if (previousMeta) {
        await saveTrackMetaEntry(track.fileName, previousMeta, deps.musicsDir);
      } else {
        await removeTrackMetaEntry(track.fileName, deps.musicsDir);
      }
      throw error;
    }
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * Fetches covers for songs that are already here but arrived without one.
 *
 * The copy pass only touches files this device is missing, so a song that
 * landed pictureless stays that way forever: it is on disk, so it is skipped,
 * and its record says it has no art, so nothing asks again. Transfers before
 * the cover handling was fixed left exactly that, and a plain re-run could
 * not repair it.
 *
 * Only records that have no cover at all are touched, and only when the
 * source says it has one, so this never overwrites art the user already has.
 * It is repair work: a failure here leaves the library exactly as it was and
 * is reported on the job rather than failing the transfer.
 */
async function healMissingCovers(
  deviceUrl: string,
  token: string | undefined,
  remote: readonly RemoteTrack[],
  deps: Required<Pick<TransferDeps, "musicsDir">> & { fetchImpl: typeof fetch },
  signal: AbortSignal,
  copiedThisRun: ReadonlySet<string>,
): Promise<number> {
  const meta = await readTrackMeta(deps.musicsDir);
  let healed = 0;
  for (const track of remote) {
    if (signal.aborted) break;
    if (!track.coverFile) continue;
    // The copy pass just tried this exact source; retrying it here would only
    // fetch the same oversized/broken image twice.
    if (copiedThisRun.has(track.fileName)) continue;
    const record = meta[track.fileName];
    // No record means the copy pass owns this file; a record with a cover is
    // already whole.
    if (!record || record.coverFile) continue;
    const coverFile = await pullCover(deviceUrl, token, track.coverFile, deps, signal);
    if (!coverFile) continue;
    if (await updateTrackMetaEntry(
      track.fileName,
      (current) => ({ ...current, coverFile, updatedAt: Date.now() }),
      deps.musicsDir,
    )) {
      healed += 1;
    }
  }
  return healed;
}

/**
 * Likes, playlists and settings, which used to stay behind entirely.
 *
 * The copy pass moves audio and records. Everything that makes a library a
 * library - what you liked, the lists you built, the keys and the audio
 * settings - lived only in the Android puller, so pulling from a phone to a
 * computer produced songs and nothing else.
 *
 * The merge is a union, never a replacement: this device's own entries come
 * first, the source's join them, and over the cap it is the oldest entries
 * that go - never the newest. The one exception is removals, which the source
 * owns for its own tracks, so a song it stopped hiding stops being hidden here
 * too.
 */

const MERGE_MAX_LIKED_IDS = 5_000;
const MERGE_MAX_REMOVED_IDS = 5_000;
const MERGE_MAX_PLAYLISTS = 200;
const MERGE_MAX_TRACK_IDS_PER_PLAYLIST = 2_000;
// Keep in step with library-store: a `disk-<255 char file name>` id is legitimate.
const MERGE_MAX_ID_LENGTH = 512;

/** Ids a mapping may rewrite; anything unmapped passes through unchanged. */
export type TrackIdMapping = Readonly<Record<string, string>>;

function appendIds(
  out: string[],
  seen: Set<string>,
  source: readonly unknown[] | undefined,
  mapping: TrackIdMapping | null,
  cap: number,
): void {
  if (!source) return;
  for (const raw of source) {
    if (out.length >= cap) return;
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const id = mapping ? mapping[trimmed] ?? trimmed : trimmed;
    // The mapping may turn a long legacy id into the short stable id, so the
    // length check belongs after it, not before.
    if (id.length > MERGE_MAX_ID_LENGTH) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
}

/**
 * The union of both sides, oldest first, trimmed to the cap from the front.
 *
 * Filling the cap as the loop went dropped the source's newest likes instead of
 * this device's oldest. Both stores append, so whatever fell off was always
 * what the source had just added: a transfer merged a full local list with the
 * source's newest and kept none of it, and the next run merged the same two
 * lists again to the same result. Past the cap the oldest go, never the newest
 * - the rule `library-store` already writes the file under.
 *
 * Both sides are given room for twice the cap so the loop guard never cuts a
 * real entry short: each list is capped where it came from, and a source that
 * sends more than that has the surplus dropped rather than the merge growing
 * without bound.
 */
function mergeIdLists(
  local: readonly unknown[] | undefined,
  remote: readonly unknown[] | undefined,
  mapping: TrackIdMapping | null,
  cap: number,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const room = cap * 2;
  appendIds(out, seen, local, mapping, room);
  appendIds(out, seen, remote, null, room);
  return out.length > cap ? out.slice(-cap) : out;
}

/**
 * Removals are the source's to decide for its own tracks.
 *
 * This device keeps the hides it made for anything the source does not track
 * (catalog entries, external ids) and takes the source's current list for
 * everything the source does. A stale entry - a removal for a song the source
 * no longer hides - falls out here instead of hiding music for good.
 */
function mergeRemovals(
  local: readonly unknown[] | undefined,
  remote: readonly unknown[] | undefined,
  mapping: TrackIdMapping | null,
  sourceLibraryIds: ReadonlySet<string>,
): string[] {
  const keptLocal: string[] = [];
  for (const raw of local ?? []) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Apply the id mapping before judging ownership: a hide made under the
    // old local id must be dropped when the source owns the mapped id and
    // does not hide it, otherwise the old hide resurrects on the new id.
    const id = mapping ? mapping[trimmed] ?? trimmed : trimmed;
    if (id.length > MERGE_MAX_ID_LENGTH) continue;
    if (id.startsWith("download-") && sourceLibraryIds.has(id.slice("download-".length))) {
      continue;
    }
    keptLocal.push(id);
  }
  return mergeIdLists(keptLocal, remote, null, MERGE_MAX_REMOVED_IDS);
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isShapedPlaylist(value: unknown): value is Record<string, unknown> {
  if (!isRecordLike(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    typeof value.name === "string" &&
    Array.isArray(value.trackIds)
  );
}

/**
 * Playlists merge by id or by name: the same list on both sides keeps this
 * device's order and gains the songs it was missing, a list only the source
 * has is adopted whole.
 */
function mergePlaylists(
  local: readonly unknown[] | undefined,
  remote: readonly unknown[] | undefined,
  mapping: TrackIdMapping | null,
): Record<string, unknown>[] {
  const merged: Record<string, unknown>[] = [];
  for (const candidate of local ?? []) {
    if (merged.length >= MERGE_MAX_PLAYLISTS) break;
    if (!isShapedPlaylist(candidate)) continue;
    const copy: Record<string, unknown> = { ...candidate };
    const ids: string[] = [];
    appendIds(ids, new Set<string>(), candidate.trackIds as unknown[], mapping, MERGE_MAX_TRACK_IDS_PER_PLAYLIST);
    copy.trackIds = ids;
    merged.push(copy);
  }

  for (const candidate of remote ?? []) {
    if (merged.length >= MERGE_MAX_PLAYLISTS) break;
    if (!isShapedPlaylist(candidate)) continue;
    const target = merged.find(
      (entry) => entry.id === candidate.id || entry.name === candidate.name,
    );
    if (!target) {
      merged.push({ ...candidate });
      continue;
    }
    const ids = Array.isArray(target.trackIds) ? (target.trackIds as string[]) : [];
    appendIds(
      ids,
      new Set<string>(ids),
      candidate.trackIds as unknown[],
      null,
      MERGE_MAX_TRACK_IDS_PER_PLAYLIST,
    );
    target.trackIds = ids;

    // Imported entries carry their own metadata, so a stream the source added
    // to this list stays playable here. Matched by id, this device's first.
    const localImported = Array.isArray(target.importedTracks) ? [...(target.importedTracks as unknown[])] : [];
    const remoteImported = Array.isArray(candidate.importedTracks) ? (candidate.importedTracks as unknown[]) : [];
    if (remoteImported.length > 0) {
      const seen = new Set<string>();
      for (const item of localImported) {
        if (isRecordLike(item) && typeof item.id === "string") seen.add(item.id);
      }
      for (const item of remoteImported) {
        if (!isRecordLike(item) || typeof item.id !== "string" || seen.has(item.id)) continue;
        seen.add(item.id);
        localImported.push(item);
      }
      target.importedTracks = localImported;
    }
  }
  return merged;
}

/**
 * The union of two library states. Pure, so the rules above can be tested
 * without a folder, a network or a running transfer.
 */
export function mergeLibraryStates(
  local: unknown,
  remote: unknown,
  mapping: TrackIdMapping | null,
  sourceLibraryIds: ReadonlySet<string>,
): Record<string, unknown> {
  const localState = isRecordLike(local) ? local : {};
  const remoteState = isRecordLike(remote) ? remote : {};
  return {
    likedIds: mergeIdLists(
      localState.likedIds as unknown[] | undefined,
      remoteState.likedIds as unknown[] | undefined,
      mapping,
      MERGE_MAX_LIKED_IDS,
    ),
    playlists: mergePlaylists(
      localState.playlists as unknown[] | undefined,
      remoteState.playlists as unknown[] | undefined,
      mapping,
    ),
    removedTrackIds: mergeRemovals(
      localState.removedTrackIds as unknown[] | undefined,
      remoteState.removedTrackIds as unknown[] | undefined,
      mapping,
      sourceLibraryIds,
    ),
    externalTracks: mergeExternalLists(
      localState.externalTracks as unknown[] | undefined,
      remoteState.externalTracks as unknown[] | undefined,
    ),
  };
}

function mergeExternalLists(
  local: readonly unknown[] | undefined,
  remote: readonly unknown[] | undefined,
): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const source of [local ?? [], remote ?? []]) {
    for (const item of source) {
      if (!isRecordLike(item) || typeof item.id !== "string") continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

/** The permanent ids the source tracks, for deciding removal ownership. */
export function sourceLibraryIdSet(remote: readonly RemoteTrack[]): Set<string> {
  const ids = new Set<string>();
  for (const track of remote) {
    if (track.libraryId) ids.add(track.libraryId);
  }
  return ids;
}

/**
 * Makes this device name a song the way the source names it.
 *
 * A like or a playlist entry points at an id derived from the track's
 * permanent id, so the source's lists only mean anything here once the shared
 * songs carry the source's id. Files copied in this run already do - the copy
 * pass wrote it. This is for the ones that were here first: their record
 * takes the source's id, and the old id is returned so the merge can move
 * this device's own likes and lists onto it in the same write.
 */
export async function alignTrackIds(
  remote: readonly RemoteTrack[],
  musicsDir: string,
): Promise<Record<string, string>> {
  const meta = await readTrackMeta(musicsDir);
  const mapping: Record<string, string> = {};
  const localByExternal = new Map<string, string>();
  for (const [fileName, record] of Object.entries(meta)) {
    const ext = normalizeExternalIdForTransfer(
      (record as { externalId?: unknown }).externalId,
    );
    if (ext && !localByExternal.has(ext)) localByExternal.set(ext, fileName);
  }
  const claimedLocal = new Set<string>();
  for (const track of remote) {
    if (!track.libraryId) continue;
    const record = meta[track.fileName];
    if (record) {
      if (record.libraryId === track.libraryId) {
        claimedLocal.add(track.fileName);
        continue;
      }
      // Without a record id the library calls the file `disk-<name>`.
      const previous = record.libraryId
        ? stableDownloadTrackId(record.libraryId)
        : `disk-${track.fileName}`;
      const next = stableDownloadTrackId(track.libraryId);
      if (previous === next) {
        claimedLocal.add(track.fileName);
        continue;
      }
      const updated = await updateTrackMetaEntry(
        track.fileName,
        (current) => ({ ...current, libraryId: track.libraryId, ...formerLibraryIds(current), updatedAt: Date.now() }),
        musicsDir,
      );
      if (updated) mapping[previous] = next;
      claimedLocal.add(track.fileName);
      continue;
    }
    // Cross-platform fallback: same song under another file name
    // (Windows title-artist vs APK random hex). Claim it instead of duplicating.
    const ext = normalizeExternalIdForTransfer(track.externalId);
    if (!ext) continue;
    const localFile = localByExternal.get(ext);
    if (!localFile || claimedLocal.has(localFile)) continue;
    const localRecord = meta[localFile];
    if (!localRecord) continue;
    // Already the right id. Claimed even though there is nothing to rewrite:
    // a second remote copy of the same song under another file name would
    // otherwise find this file unclaimed and map its libraryId onto itself
    // again, so which copy owned the id would depend on the order they arrived.
    if (localRecord.libraryId === track.libraryId) {
      claimedLocal.add(localFile);
      continue;
    }
    const previous = localRecord.libraryId
      ? stableDownloadTrackId(localRecord.libraryId)
      : `disk-${localFile}`;
    const next = stableDownloadTrackId(track.libraryId);
    if (previous === next) {
      claimedLocal.add(localFile);
      continue;
    }
    const updated = await updateTrackMetaEntry(
      localFile,
      (current) => ({ ...current, libraryId: track.libraryId, ...formerLibraryIds(current), updatedAt: Date.now() }),
      musicsDir,
    );
    if (updated) mapping[previous] = next;
    claimedLocal.add(localFile);
  }
  return mapping;
}

/**
 * The ids a record answered to before taking the source's.
 *
 * The merge moves likes and lists onto the new id, but only on the server and
 * only when it runs to the end. Song remixes and play counts live in the page
 * under the old id and were left behind, so a shared song lost its remix and
 * its place in Most Played. Kept on the record, the page maps the old id to
 * the new one itself, and a merge that never ran is caught up the same way.
 */
function formerLibraryIds(record: TrackMetaEntry): Pick<TrackMetaEntry, "previousLibraryIds"> {
  if (!record.libraryId) return {};
  const ids = [...(record.previousLibraryIds ?? []), record.libraryId];
  return { previousLibraryIds: Array.from(new Set(ids)).slice(-50) };
}

/** The source's library state, or null when it will not give one. */
export async function fetchRemoteLibraryState(
  deviceUrl: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetchImpl(`${deviceUrl}/api/library`, {
    headers: authHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error(`Listeler alinamadi (HTTP ${response.status}).`);
  const body: unknown = await readJsonWithinLimit(response);
  if (!isRecordLike(body)) return null;
  return body.state ?? null;
}

/** The source's staged keys and audio settings, or null when it staged none. */
export async function fetchRemoteSettings(
  deviceUrl: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetchImpl(`${deviceUrl}/api/device-keys`, {
    headers: authHeaders(token),
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error(`Ayarlar alinamadi (HTTP ${response.status}).`);
  const body: unknown = await readJsonWithinLimit(response);
  if (!isRecordLike(body)) return null;
  return body.bundle ?? null;
}

/**
 * Where a pulled settings bundle waits for the browser to adopt it.
 *
 * The keys and the audio settings live in the browser, not on the server, so
 * a transfer has nowhere to put them but a file the page can read back. The
 * same name the phone uses, so both sides of a transfer speak of one thing.
 */
export const SHARED_SETTINGS_FILE = ".turkify-shared-settings.json";

export async function readSharedSettings(musicsDir: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(path.join(musicsDir, SHARED_SETTINGS_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw.replace(/^﻿/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeSharedSettings(bundle: unknown, musicsDir: string): Promise<void> {
  const target = path.join(musicsDir, SHARED_SETTINGS_FILE);
  return withFileLock(target, "node", () => writeSharedSettingsUnlocked(bundle, musicsDir));
}

async function writeSharedSettingsUnlocked(bundle: unknown, musicsDir: string): Promise<void> {
  await fs.mkdir(musicsDir, { recursive: true });
  const target = path.join(musicsDir, SHARED_SETTINGS_FILE);
  const temporary = path.join(
    musicsDir,
    `${SHARED_SETTINGS_FILE}.tmp-${process.pid}-${randomUUID()}`,
  );
  try {
    await fs.writeFile(temporary, JSON.stringify(bundle), "utf8");
    await fs.rename(temporary, target);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

/** Removes a previous source's staged settings so they cannot be adopted later. */
async function clearSharedSettings(musicsDir: string): Promise<void> {
  const target = path.join(musicsDir, SHARED_SETTINGS_FILE);
  await withFileLock(target, "node", async () => {
    await fs.rm(target, { force: true });
  });
}

/**
 * Everything that is not audio: the source's likes, lists and settings.
 *
 * Runs once the copying is done, because it has to see the files that
 * arrived - a like only means something when the song it names is here. Each
 * half is reported separately on the job and neither can fail the transfer:
 * songs that arrived are the user's whatever happens to the bookkeeping.
 */
async function pullLibraryAndSettings(
  job: TransferJob,
  deviceUrl: string,
  token: string | undefined,
  remote: readonly RemoteTrack[],
  deps: Required<Pick<TransferDeps, "musicsDir">> & { fetchImpl: typeof fetch },
  signal: AbortSignal,
): Promise<void> {
  const timed = () => AbortSignal.any([signal, AbortSignal.timeout(BOOKKEEPING_TIMEOUT_MS)]);
  try {
    // The source's names for the songs we share, before its lists are read:
    // the merge below moves this device's own likes onto those names.
    const mapping = await alignTrackIds(remote, deps.musicsDir);
    const remoteState = await fetchRemoteLibraryState(deviceUrl, token, deps.fetchImpl, timed());
    if (remoteState) {
      // Under the same lock as a page's save, so neither overwrites the other.
      await withLibraryLock(async () => {
        const localState = await readLibraryFile(deps.musicsDir);
        const merged = mergeLibraryStates(
          localState,
          remoteState,
          mapping,
          sourceLibraryIdSet(remote),
        );
        await writeLibraryFile(merged, deps.musicsDir);
      }, deps.musicsDir);
      job.libraryMerged = true;
    } else {
      job.syncError = "Cihaz liste vermedi. Sarkilar duruyor.";
    }
  } catch (error) {
    job.syncError = `Listeler birlestirilemedi (${
      error instanceof Error ? error.message : String(error)
    }). Sarkilar duruyor.`;
  }

  try {
    const bundle = await fetchRemoteSettings(deviceUrl, token, deps.fetchImpl, timed());
    if (bundle) {
      // Spotify keys from an older device are dropped: search needs none now.
      const settings = isRecordLike(bundle)
        ? Object.fromEntries(Object.entries(bundle).filter(([key]) => key !== "spotify"))
        : bundle;
      await writeSharedSettings(settings, deps.musicsDir);
      job.settingsState = "pulled";
    } else {
      // The source has nothing staged: its Turkify page has not run since it
      // started. Remove the previous source's file, or a later adoption
      // would resurrect stale settings/history.
      await clearSharedSettings(deps.musicsDir);
      job.settingsState = "not_staged";
    }
  } catch (error) {
    job.settingsState = "error";
    job.settingsError = `Ayarlar alinamadi (${
      error instanceof Error ? error.message : String(error)
    }).`;
  }
}

/**
 * Starts a transfer and returns its job straight away; the copying continues
 * in the background and the caller polls for progress.
 */
export function startTransfer(
  id: string,
  deviceUrl: string,
  token: string | undefined,
  deps: TransferDeps,
): TransferJob {
  const fetchImpl = deps.fetchImpl ?? fetch;
  // The slot was claimed by `reserveTransfer`; adopt that record so the job
  // the caller already saw keeps its identity.
  const job: TransferJob = transferJobs.get(id) ?? {
    id,
    deviceUrl,
    state: "running",
    total: 0,
    copied: 0,
    skipped: 0,
    failed: 0,
    currentFile: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  // Cancelled between reserve and start: stay cancelled.
  if (job.state === "cancelled") return job;
  job.state = "running";
  job.deviceUrl = deviceUrl;
  transferJobs.set(id, job);
  const controller = new AbortController();
  transferAborts.set(id, controller);

  void (async () => {
    try {
      const remote = await fetchRemoteTracks(deviceUrl, token, fetchImpl, controller.signal);
      // Whatever an interrupted run left half-written goes before a byte
      // of this one is fetched.
      await sweepPartials(deps.musicsDir);
      const local = await localFileNames(deps.musicsDir);
      const localMeta = await readTrackMeta(deps.musicsDir);
      const localExternalIds = new Set<string>();
      for (const [fileName, record] of Object.entries(localMeta)) {
        // A record without its audio file must not mark the track as present;
        // that is exactly the state an interrupted meta-before-rename leaves.
        if (!local.has(fileName.toLowerCase())) continue;
        const ext = normalizeExternalIdForTransfer(
          (record as { externalId?: unknown }).externalId,
        );
        if (ext) localExternalIds.add(ext);
      }
      const pending = pendingTransfers(remote, local, localExternalIds);
      job.skipped = remote.length - pending.length;
      job.total = pending.length;
      // Reset by every success: what matters is failures in a row, not the
      // total, so a handful of bad files spread through a big run is fine.
      let consecutiveFailures = 0;
      // Set when the source stopped answering; nothing more can come from it.
      let sourceGone = false;
      const copiedThisRun = new Set<string>();
      for (const track of pending) {
        if (controller.signal.aborted) {
          job.state = "cancelled";
          break;
        }
        job.currentFile = track.title ?? track.fileName;
        try {
          await copyOne(deviceUrl, token, track, { musicsDir: deps.musicsDir, fetchImpl }, controller.signal);
          job.copied += 1;
          copiedThisRun.add(track.fileName);
          consecutiveFailures = 0;
        } catch (error) {
          if (controller.signal.aborted) {
            job.state = "cancelled";
            break;
          }
          // One bad track must not end the whole transfer, but its reason is
          // kept: "5 failed" alone never told a refused token from a file too big.
          job.failed += 1;
          consecutiveFailures += 1;
          job.lastError = error instanceof Error ? error.message : String(error);

          // But a source that has gone must end it now. Without this the run
          // worked through every remaining song against a device that was no
          // longer there, showing "copying" the whole time and never saying
          // what went wrong.
          if (!(await stillReachable(deviceUrl, fetchImpl, controller.signal))) {
            if (controller.signal.aborted) {
              job.state = "cancelled";
              break;
            }
            job.state = "error";
            job.error = `Cihaz baglantisi koptu. ${job.copied} parca alindi, aktarim durduruldu.`;
            sourceGone = true;
            break;
          }
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            job.state = "error";
            job.error = `Ust uste ${consecutiveFailures} parca alinamadi (son hata: ${job.lastError}). ${job.copied} parca alindi, aktarim durduruldu.`;
            break;
          }
        }
      }
      if (job.state === "running") {
        // Repair before declaring success: songs that arrived pictureless in
        // an earlier, interrupted run are only reachable from here, because
        // the copy pass skips files that are already on disk.
        try {
          await healMissingCovers(
            deviceUrl,
            token,
            remote,
            { musicsDir: deps.musicsDir, fetchImpl },
            controller.signal,
            copiedThisRun,
          );
        } catch (error) {
          // Repair is a bonus; the songs that arrived are still good.
          void error;
        }
      }
      // Likes and lists come along even when the copy stopped early on bad
      // files: the songs that did arrive are the user's, and so are their
      // places in the lists. Only a source that is gone has nothing to give.
      if (job.state === "running" || (job.state === "error" && !sourceGone)) {
        await pullLibraryAndSettings(
          job,
          deviceUrl,
          token,
          remote,
          { musicsDir: deps.musicsDir, fetchImpl },
          controller.signal,
        );
      }
      // A cancel during the closing pass breaks its requests and they are
      // recorded as sync errors, so the job would still read "done".
      if (job.state === "running") job.state = controller.signal.aborted ? "cancelled" : "done";
    } catch (error) {
      job.state = controller.signal.aborted ? "cancelled" : "error";
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      job.currentFile = null;
      job.finishedAt = Date.now();
      transferAborts.delete(id);
      // The map is keyed by a fresh uuid per run, so without this every
      // transfer ever started stays in memory for the life of the process.
      sweepFinishedJobs();
    }
  })();

  return job;
}
