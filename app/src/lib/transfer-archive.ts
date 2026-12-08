import fs from "fs";
import type { FileHandle } from "fs/promises";
import path from "path";

import { LIBRARY_TRACKS } from "../data/tracks";
import { parseAudioFormat } from "./audio-format";
import { sanitizeEq, sanitizeRemix } from "./audio-effects";
import { stableDownloadTrackId } from "./library-identity";
import { readLibraryFile } from "./library-store";
import { ensureTrackLibraryIds, type TrackMetaMap } from "./track-meta";
import type { LibraryState, Track, YoutubeKey } from "./types";
import { isValidYoutubeKey } from "./youtube-key";
import { cleanWrappedTransferFields, type WrappedTransferFields } from "./wrapped-transfer";

/**
 * The "Send to iPhone" file: one plain tar holding the whole `Musics` library
 * plus the settings that live only in this browser.
 *
 * Why a file and not the paired-device pull: the iPhone app is a Safari PWA
 * served over HTTPS, and Safari will not let an HTTPS page talk to this
 * computer's plain-http LAN address. A file carried over AirDrop or Files has
 * no such wall.
 *
 * Why tar: every size is known before the first byte goes out, so the archive
 * streams straight from disk with an exact Content-Length, and the phone can
 * index it by reading 512-byte headers without unpacking anything. No new
 * dependency either, which matters for the offline packages.
 *
 * Layout: `turkify-transfer.json` (manifest) first, then `media/NNNNN.ext` and
 * `covers/NNNNN.ext`. Entry names are ASCII on purpose; the real (often
 * Turkish) file names ride inside the manifest, so the 100-byte tar name
 * field never truncates anything.
 *
 * Server side only: uses `fs`/`path`, must not enter the client bundle.
 */

export const TRANSFER_ARCHIVE_FORMAT = "turkify-transfer";
export const TRANSFER_ARCHIVE_VERSION = 1;
export const TRANSFER_MANIFEST_ENTRY = "turkify-transfer.json";
/**
 * The phone's importer accepts 1 GB per media file (`PWA_MAX_AUDIO_BYTES` in
 * the iOS PWA). Keep both directions on the same contract: a 200 MB cap here
 * silently dropped large lossless audio, while a 4 GB video cap let files
 * into the archive that the phone would refuse after the whole transfer.
 */
export const TRANSFER_MAX_AUDIO_BYTES = 1024 * 1024 * 1024;
export const TRANSFER_MAX_VIDEO_BYTES = 1024 * 1024 * 1024;

const MAX_COVER_BYTES = 5 * 1024 * 1024;
const MAX_SETTINGS_ENTRIES = 500;
const MAX_HISTORY_ENTRIES = 5_000;
const MAX_ID_LENGTH = 512;
const BLOCK = 512;
const READ_CHUNK = 256 * 1024;
const DURATIONS_FILE = ".turkify-durations.json";

const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac"]);
// A downloaded podcast is part of the library like any song is, so it rides
// the same archive. Only the containers the app can actually play.
const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".webm", ".mkv", ".mov"]);
const TRANSFERABLE_EXTENSIONS = new Set([...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS]);
const COVER_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];

export interface TransferSettings extends WrappedTransferFields {
  youtube?: YoutubeKey;
  audioFormat?: "aac" | "opus";
  eq?: number[];
  remix?: { speed: number; reverb: number; bass: number };
  trackRemix?: Record<string, { speed: number; reverb: number; bass: number }>;
  history?: Record<string, { count: number; lastPlayed: number }>;
}

export interface TransferManifestTrack {
  /** The id likes and playlists use on this computer. */
  trackId: string;
  entry: string;
  fileName: string;
  size: number;
  title: string;
  artist: string;
  album: string;
  duration: number;
  origin?: "spotify" | "youtube" | "instagram";
  externalId?: string;
  libraryId?: string;
  previousFileNames?: string[];
  cover?: { entry: string; fileName: string; size: number };
}

interface ArchiveFile {
  name: string;
  path: string;
  size: number;
  /** Identity captured when the plan was made; checked again at open. */
  dev?: number;
  ino?: number;
  mtimeMs?: number;
}

export interface TransferArchivePlan {
  tracks: TransferManifestTrack[];
  files: ArchiveFile[];
  library: LibraryState | null;
  skippedLarge: number;
}

export interface TransferArchiveSummary {
  tracks: number;
  covers: number;
  bytes: number;
  skippedLarge: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function statFile(filePath: string): Promise<fs.Stats | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function fileIdentity(stat: fs.Stats): Pick<ArchiveFile, "dev" | "ino" | "mtimeMs"> {
  return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
}

async function readDurations(dir: string): Promise<Record<string, { size: number; modifiedAt: number; duration: number }>> {
  try {
    const parsed: unknown = JSON.parse(await fs.promises.readFile(path.join(dir, DURATIONS_FILE), "utf8"));
    return isRecord(parsed) ? (parsed as Record<string, { size: number; modifiedAt: number; duration: number }>) : {};
  } catch {
    return {};
  }
}

/**
 * `ensureTrackLibraryIds` may have just given a record its permanent id while
 * the library still names it by the old `disk-<file>` id. The archive has to
 * carry that mapping, otherwise likes/lists/hides point at ids the phone can
 * never resolve and a hidden track slips into the export.
 */
function remapLibraryForArchive(library: LibraryState | null, meta: TrackMetaMap): LibraryState | null {
  if (!library) return library;
  const mapping = new Map<string, string>();
  // Current file names first, so a previous name that now belongs to another
  // track cannot steal its mapping.
  for (const [fileName, record] of Object.entries(meta)) {
    if (!record?.libraryId) continue;
    mapping.set(`disk-${fileName}`, stableDownloadTrackId(record.libraryId));
  }
  for (const record of Object.values(meta)) {
    if (!record?.libraryId) continue;
    const target = stableDownloadTrackId(record.libraryId);
    for (const previous of record.previousFileNames ?? []) {
      const key = `disk-${previous}`;
      if (!mapping.has(key)) mapping.set(key, target);
    }
    for (const previous of record.previousLibraryIds ?? []) {
      if (!previous) continue;
      const key = stableDownloadTrackId(previous);
      if (!mapping.has(key)) mapping.set(key, target);
    }
  }
  if (mapping.size === 0) return library;

  const remap = (ids: readonly string[] | undefined): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of ids ?? []) {
      const mapped = mapping.get(id) ?? id;
      if (seen.has(mapped)) continue;
      seen.add(mapped);
      out.push(mapped);
    }
    return out;
  };

  return {
    ...library,
    likedIds: remap(library.likedIds),
    removedTrackIds: remap(library.removedTrackIds),
    playlists: library.playlists?.map((playlist) => ({
      ...playlist,
      trackIds: remap(playlist.trackIds),
    })),
  };
}

/** Catalog files sit in `Musics` too, but likes know them by their catalog id. */
function catalogByFileName(catalog: readonly Track[]): Map<string, { id: string; title: string; artist: string; album: string; duration: number }> {
  const out = new Map<string, { id: string; title: string; artist: string; album: string; duration: number }>();
  for (const track of catalog) {
    if (track.source !== "library") continue;
    const match = /[?&]f=([^&]+)/.exec(track.url);
    if (!match?.[1]) continue;
    try {
      out.set(decodeURIComponent(match[1]), {
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration: track.duration,
      });
    } catch {
      // A malformed catalog URL only loses the id mapping, never the file.
    }
  }
  return out;
}

/**
 * Decides what goes into the archive. Mirrors `/api/media/list`: root-level
 * audio only, cover from the info record or a same-named image. Tracks the
 * user removed stay behind, like the paired-device pull does.
 */
export async function planTransferArchive(
  dir: string,
  catalog: readonly Track[] = LIBRARY_TRACKS,
): Promise<TransferArchivePlan> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const [meta, storedLibrary, durations] = await Promise.all([
    ensureTrackLibraryIds(dir),
    readLibraryFile(dir),
    readDurations(dir),
  ]);
  // `ensureTrackLibraryIds` may have just minted stable ids; rewrite the
  // library's old `disk-*` references before deciding what is hidden and
  // before the manifest is serialized, so the phone can bind them.
  const library = remapLibraryForArchive(storedLibrary, meta);
  const hidden = new Set(library?.removedTrackIds ?? []);
  const catalogFiles = catalogByFileName(catalog);
  const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  const audioNames = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .filter((name) => TRANSFERABLE_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b));

  const tracks: TransferManifestTrack[] = [];
  const files: ArchiveFile[] = [];
  let skippedLarge = 0;

  for (const fileName of audioNames) {
    const audioPath = path.join(dir, fileName);
    const stat = await statFile(audioPath);
    if (!stat || stat.size === 0) continue;
    const isVideo = VIDEO_EXTENSIONS.has(path.extname(fileName).toLowerCase());
    if (stat.size > (isVideo ? TRANSFER_MAX_VIDEO_BYTES : TRANSFER_MAX_AUDIO_BYTES)) {
      skippedLarge += 1;
      continue;
    }
    const record = meta[fileName];
    const catalogTrack = catalogFiles.get(fileName);
    const trackId = catalogTrack?.id
      ?? (record?.libraryId ? stableDownloadTrackId(record.libraryId) : `disk-${fileName}`);
    if (hidden.has(trackId)) continue;

    const number = String(tracks.length + 1).padStart(5, "0");
    const ext = path.extname(fileName).toLowerCase();
    const entry = `media/${number}${ext}`;
    const stem = fileName.slice(0, fileName.length - path.extname(fileName).length);
    const coverCandidates = [
      ...(record?.coverFile ? [record.coverFile] : []),
      ...COVER_EXTENSIONS.map((imageExt) => `${stem}${imageExt}`),
    ];
    let cover: TransferManifestTrack["cover"];
    for (const candidate of coverCandidates) {
      const coverExt = path.extname(candidate).toLowerCase();
      if (!names.has(candidate) || !COVER_EXTENSIONS.includes(coverExt)) continue;
      const coverStat = await statFile(path.join(dir, candidate));
      if (!coverStat || coverStat.size === 0 || coverStat.size > MAX_COVER_BYTES) continue;
      cover = { entry: `covers/${number}${coverExt}`, fileName: candidate, size: coverStat.size };
      files.push({
        name: cover.entry,
        path: path.join(dir, candidate),
        size: coverStat.size,
        ...fileIdentity(coverStat),
      });
      break;
    }
    const known = durations[fileName];
    const duration = known && known.size === stat.size && known.modifiedAt === stat.mtimeMs
      && Number.isFinite(known.duration) && known.duration > 0
      ? known.duration
      : catalogTrack?.duration ?? 0;

    files.push({ name: entry, path: audioPath, size: stat.size, ...fileIdentity(stat) });
    tracks.push({
      trackId,
      entry,
      fileName,
      size: stat.size,
      title: record?.title || catalogTrack?.title || stem,
      artist: record?.artist || catalogTrack?.artist || "",
      album: record?.album || catalogTrack?.album || "",
      duration,
      ...(record?.origin ? { origin: record.origin } : {}),
      ...(record?.externalId ? { externalId: record.externalId } : {}),
      ...(record?.libraryId ? { libraryId: record.libraryId } : {}),
      ...(record?.previousFileNames?.length ? { previousFileNames: record.previousFileNames } : {}),
      ...(cover ? { cover } : {}),
    });
  }

  return { tracks, files, library, skippedLarge };
}

export function summarizeTransferPlan(plan: TransferArchivePlan): TransferArchiveSummary {
  return {
    tracks: plan.tracks.length,
    covers: plan.tracks.filter((track) => track.cover).length,
    bytes: plan.files.reduce((total, file) => total + file.size, 0),
    skippedLarge: plan.skippedLarge,
  };
}

function cleanRemixValues(value: unknown): { speed: number; reverb: number; bass: number } | null {
  if (!isRecord(value)) return null;
  const { speed, reverb, bass } = value;
  if (
    typeof speed !== "number" || !Number.isFinite(speed) ||
    typeof reverb !== "number" || !Number.isFinite(reverb) ||
    typeof bass !== "number" || !Number.isFinite(bass)
  ) {
    return null;
  }
  return sanitizeRemix({ speed, reverb, bass });
}

/**
 * Settings come from this computer's browser inside the export request. Every
 * field is validated again here; anything malformed is dropped rather than
 * failing the whole export.
 */
export function cleanTransferSettings(input: unknown): TransferSettings {
  if (!isRecord(input)) return {};
  const out: TransferSettings = {};
  const youtube = input.youtube;
  if (isValidYoutubeKey(youtube)) out.youtube = { apiKey: youtube.apiKey.trim() };
  // parseAudioFormat answers a missing value with the default; only a format
  // this browser actually stored should travel.
  if (typeof input.audioFormat === "string") {
    const format = parseAudioFormat(input.audioFormat);
    if (format.ok) out.audioFormat = format.value;
  }
  if (Array.isArray(input.eq)) out.eq = sanitizeEq(input.eq);
  const remix = cleanRemixValues(input.remix);
  if (remix) out.remix = remix;

  if (isRecord(input.trackRemix)) {
    const trackRemix: NonNullable<TransferSettings["trackRemix"]> = {};
    for (const [id, value] of Object.entries(input.trackRemix)) {
      if (!id || id.length > MAX_ID_LENGTH || id.startsWith("blob:")) continue;
      const cleaned = cleanRemixValues(value);
      if (!cleaned || (cleaned.speed === 1 && cleaned.reverb === 0 && cleaned.bass === 0)) continue;
      trackRemix[id] = cleaned;
      if (Object.keys(trackRemix).length >= MAX_SETTINGS_ENTRIES) break;
    }
    if (Object.keys(trackRemix).length > 0) out.trackRemix = trackRemix;
  }

  if (isRecord(input.history)) {
    const entries: Array<{ id: string; count: number; lastPlayed: number }> = [];
    for (const [id, value] of Object.entries(input.history)) {
      if (!id || id.length > MAX_ID_LENGTH || id.startsWith("blob:") || !isRecord(value)) continue;
      const { count, lastPlayed } = value;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) continue;
      if (typeof lastPlayed !== "number" || !Number.isFinite(lastPlayed)) continue;
      entries.push({ id, count, lastPlayed });
    }
    entries.sort((a, b) => b.count - a.count || b.lastPlayed - a.lastPlayed);
    if (entries.length > 0) {
      out.history = Object.fromEntries(
        entries.slice(0, MAX_HISTORY_ENTRIES).map((entry) => [entry.id, { count: entry.count, lastPlayed: entry.lastPlayed }]),
      );
    }
  }
  Object.assign(out, cleanWrappedTransferFields(input));
  return out;
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  target.set(Buffer.from(`${value.toString(8).padStart(length - 1, "0")}\0`, "ascii"), offset);
}

/** A ustar header for a regular file. Names are generated ASCII, never user input. */
export function tarHeader(name: string, size: number, mtimeSeconds: number): Uint8Array {
  const header = new Uint8Array(BLOCK);
  const nameBytes = Buffer.from(name, "ascii");
  if (nameBytes.length > 100) throw new Error(`Tar entry name too long: ${name}`);
  header.set(nameBytes, 0);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSeconds);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.set(Buffer.from("ustar 00", "ascii"), 257);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.set(Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "ascii"), 148);
  return header;
}

function paddedSize(size: number): number {
  return Math.ceil(size / BLOCK) * BLOCK;
}

/**
 * Exactly `size` bytes of the file. One that shrank or vanished since the
 * plan was made is zero-filled, so every later header still sits where the
 * archive length promised.
 *
 * Only a file that is genuinely gone is padded that way. A file that exists
 * but will not open - held by an indexer or an antivirus on Windows, no read
 * permission on POSIX - ends the export instead: padded with zeros it looks
 * like a track that plays and is silence, and the phone cannot tell the
 * difference, so a locked file used to arrive intact and silent.
 */
async function* fileBytes(file: ArchiveFile): AsyncGenerator<Uint8Array> {
  let remaining = file.size;
  let handle: FileHandle | null = null;
  let opened: fs.Stats | null = null;
  try {
    try {
      handle = await fs.promises.open(file.path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      handle = null;
    }
    if (handle) {
      // The plan's size/identity is the archive's promise. A file that was
      // replaced, grew, shrank or was edited before open must not be streamed
      // under the old header.
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("Arsiv kaynagi artik dosya degil.");
      if (stat.size !== file.size) throw new Error("Dosya planlandiktan sonra boyut degistirdi.");
      if (file.ino !== undefined && (stat.ino !== file.ino || stat.dev !== file.dev)) {
        throw new Error("Dosya planlandiktan sonra degistirildi.");
      }
      if (file.mtimeMs !== undefined && stat.mtimeMs !== file.mtimeMs) {
        throw new Error("Dosya planlandiktan sonra duzenlendi.");
      }
      opened = stat;
    }
    while (handle && remaining > 0) {
      const chunkSize = Math.min(READ_CHUNK, remaining);
      const buffer = Buffer.alloc(chunkSize);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      // A file that exists but ends early is a broken archive, not something
      // to pad with zeros and report as a successful transfer.
      if (bytesRead === 0) throw new Error("Dosya export sirasinda kisaldi.");
      remaining -= bytesRead;
      yield new Uint8Array(buffer.subarray(0, bytesRead));
    }
    if (handle && opened) {
      // Catch an in-place edit that happened while the bytes were streaming.
      const after = await handle.stat();
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ino !== opened.ino) {
        throw new Error("Dosya export sirasinda degisti.");
      }
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
  // Only a file that was already gone at open keeps the old aligned-padding
  // behaviour; a file that existed and came up short throws above.
  while (remaining > 0) {
    const size = Math.min(READ_CHUNK, remaining);
    remaining -= size;
    yield new Uint8Array(size);
  }
}

async function* archiveChunks(plan: TransferArchivePlan, manifest: Uint8Array, mtimeSeconds: number): AsyncGenerator<Uint8Array> {
  yield tarHeader(TRANSFER_MANIFEST_ENTRY, manifest.length, mtimeSeconds);
  yield manifest;
  if (paddedSize(manifest.length) > manifest.length) yield new Uint8Array(paddedSize(manifest.length) - manifest.length);
  for (const file of plan.files) {
    yield tarHeader(file.name, file.size, mtimeSeconds);
    yield* fileBytes(file);
    if (paddedSize(file.size) > file.size) yield new Uint8Array(paddedSize(file.size) - file.size);
  }
  yield new Uint8Array(BLOCK * 2);
}

/** Streams the archive from disk; `size` is exact, so the browser shows real progress. */
export function createTransferArchiveStream(
  plan: TransferArchivePlan,
  settings: TransferSettings = {},
  createdAt: number = Date.now(),
): { stream: ReadableStream<Uint8Array>; size: number } {
  // Strip huge embedded cover data urls from manifest to prevent V8 512MB string limit crash
  const sanitizedLibrary = plan.library
    ? {
        ...plan.library,
        playlists: plan.library.playlists?.map((p) => {
          if (p.cover && p.cover.startsWith("data:") && p.cover.length > 200_000) {
            const { cover: _cover, ...rest } = p;
            return rest;
          }
          return p;
        }),
      }
    : null;

  const manifest = Buffer.from(
    JSON.stringify({
      format: TRANSFER_ARCHIVE_FORMAT,
      version: TRANSFER_ARCHIVE_VERSION,
      createdAt,
      tracks: plan.tracks,
      library: sanitizedLibrary,
      settings,
    }),
    "utf8",
  );
  const size =
    BLOCK +
    paddedSize(manifest.length) +
    plan.files.reduce((total, file) => total + BLOCK + paddedSize(file.size), 0) +
    BLOCK * 2;
  const chunks = archiveChunks(plan, manifest, Math.floor(createdAt / 1000));
  let isClosed = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (isClosed) return;
        // Backpressure control: if downstream consumer's buffer is saturated, do not pull more
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          return;
        }
        try {
          const next = await chunks.next();
          if (next.done) {
            isClosed = true;
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          isClosed = true;
          controller.error(error);
        }
      },
      async cancel() {
        isClosed = true;
        await chunks.return(undefined);
      },
    },
    {
      // High water mark capped to prevent memory accumulation while backpressure resolves
      highWaterMark: 2,
      size() {
        return 1;
      },
    },
  );
  return { stream, size };
}
