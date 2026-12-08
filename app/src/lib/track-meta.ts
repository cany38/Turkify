import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { MUSICS_DIR } from "./musics-dir";
import { withFileLock } from "./file-lock";

/**
 * Info file inside the `Musics` folder: every downloaded track's title,
 * artist, album, source and cover file name live here.
 *
 * The list used to drop everything but the file name; covers were reassigned
 * by list order on every load. This file closes that loss. Files without a
 * record (dropped in by hand) still derive from the file name, keeps working.
 *
 * Server side only: uses `fs`/`path`, must not enter the client bundle.
 */

export const TRACK_META_FILE = ".turkify-meta.json";

export interface TrackMetaEntry {
  title: string;
  artist: string;
  album: string;
  origin?: "spotify" | "youtube" | "instagram";
  coverFile?: string;
  /**
   * Id of the search record it was downloaded from (`youtube-<videoId>`,
   * `spotify-<id>`). The Download button on the search row greys out from
   * here, never downloads twice.
   */
  externalId?: string;
  /** Id stable across likes and lists even when the file name/extension changes. */
  libraryId?: string;
  /** Pre-codec-migration file names; for old localStorage ids. */
  previousFileNames?: string[];
  /**
   * Library ids this record carried before a transfer gave it the source's.
   * The page keeps song remixes and play counts under the old id, and likes
   * and lists too when the merge never got to run; this is how they follow.
   */
  previousLibraryIds?: string[];
  /** Downloaded through the Podcast source: yellow badge, kept out of song lists. */
  podcast?: true;
  /** Video height in pixels of a downloaded video podcast; absent for audio-only. */
  videoHeight?: number;
  /** True for user-uploaded video files (needed to tell .webm video from audio). */
  video?: true;
  updatedAt: number;
}

export type TrackMetaMap = Record<string, TrackMetaEntry>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const COVER_FILE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".avif",
  ".bmp",
]);

/**
 * A cover lives next to the audio as one plain image file name. Metadata can
 * be edited on disk, so reject paths, dotfiles and non-image extensions before
 * any cleanup uses the name to delete something.
 */
export function isSafeCoverFileName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith(".")) return false;
  if (value.includes("/") || value.includes("\\")) return false;
  if (/[\x00-\x1F\x7F]/.test(value)) return false;
  if (path.basename(value) !== value) return false;
  return COVER_FILE_EXTENSIONS.has(path.extname(value).toLowerCase());
}

/** Broken or foreign-field records are filtered so they never break the list. */
export function isMetaEntry(value: unknown): value is TrackMetaEntry {
  if (!isRecord(value)) return false;
  if (typeof value.title !== "string") return false;
  if (typeof value.artist !== "string") return false;
  if (typeof value.album !== "string") return false;
  if (value.origin !== undefined && value.origin !== "spotify" && value.origin !== "youtube" && value.origin !== "instagram") {
    return false;
  }
  if (value.coverFile !== undefined && !isSafeCoverFileName(value.coverFile)) return false;
  if (value.externalId !== undefined) {
    if (typeof value.externalId !== "string") return false;
    if (value.externalId.length === 0 || value.externalId.length > 120) return false;
    if (value.externalId.includes("/") || value.externalId.includes("\\")) return false;
  }
  if (value.libraryId !== undefined) {
    if (typeof value.libraryId !== "string") return false;
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(value.libraryId)) return false;
  }
  if (value.previousFileNames !== undefined) {
    if (!Array.isArray(value.previousFileNames) || value.previousFileNames.length > 50) {
      return false;
    }
    if (
      value.previousFileNames.some(
        (fileName) =>
          typeof fileName !== "string" ||
          !fileName ||
          fileName.startsWith(".") ||
          path.basename(fileName) !== fileName,
      )
    ) {
      return false;
    }
  }
  if (value.previousLibraryIds !== undefined) {
    if (!Array.isArray(value.previousLibraryIds) || value.previousLibraryIds.length > 50) {
      return false;
    }
    if (
      value.previousLibraryIds.some(
        (id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(id),
      )
    ) {
      return false;
    }
  }
  if (value.podcast !== undefined && value.podcast !== true) return false;
  if (value.video !== undefined && value.video !== true) return false;
  if (value.videoHeight !== undefined) {
    if (
      typeof value.videoHeight !== "number" ||
      !Number.isInteger(value.videoHeight) ||
      value.videoHeight < 100 ||
      value.videoHeight > 4320
    ) {
      return false;
    }
  }
  if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return false;
  return true;
}

/** Missing or broken file returns empty; not an error, means an unrecorded track. */
export async function readTrackMeta(dir: string = MUSICS_DIR): Promise<TrackMetaMap> {
  try {
    const raw = await fs.promises.readFile(path.join(dir, TRACK_META_FILE), "utf8");
    // Hand-edited files may save with a BOM; stripped before JSON.parse.
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) return {};
    const out: TrackMetaMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!key || key.startsWith(".") || path.basename(key) !== key || /[\x00-\x1F\x7F]/.test(key)) continue;
      if (isMetaEntry(value)) {
        out[key] = value;
      } else if (isRecord(value) && value.coverFile !== undefined) {
        // A bad cover name must not cost the track its title; only the
        // cover reference is dropped.
        const { coverFile: _unsafe, ...rest } = value;
        if (isMetaEntry(rest)) out[key] = rest;
      }
    }
    return out;
  } catch {
    return {};
  }
}

// Kept on globalThis: dev-server HMR reloads this module, and two copies of
// the lock would let their passes interleave again.
const metaLock = globalThis as typeof globalThis & { __turkifyTrackMetaLock?: Promise<void> };

/**
 * Runs one read-modify-write pass over the info file at a time. Without it a
 * list read's cleanup could read, then write back over a record a download
 * saved in between, and that song would lose its title and like/list ties.
 */
export function withTrackMetaLock<T>(run: () => Promise<T>, dir: string = MUSICS_DIR): Promise<T> {
  const previous = metaLock.__turkifyTrackMetaLock ?? Promise.resolve();
  const execute = () => withFileLock(path.join(dir, TRACK_META_FILE), "node", run);
  const result = previous.then(execute, execute);
  metaLock.__turkifyTrackMetaLock = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export async function writeTrackMeta(
  map: Record<string, unknown>,
  dir: string = MUSICS_DIR,
): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  const target = path.join(dir, TRACK_META_FILE);
  const temporary = path.join(
    dir,
    `${TRACK_META_FILE}.tmp-${process.pid}-${randomUUID()}`,
  );
  try {
    const handle = await fs.promises.open(temporary, "w");
    try {
      await handle.writeFile(JSON.stringify(map), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(temporary, target);
  } finally {
    await fs.promises.unlink(temporary).catch(() => undefined);
  }
}

/**
 * Raw read for write paths: even unverified input is preserved verbatim.
 *
 * `ok` is true only when the file is missing or truly empty and rewriting
 * is safe. When the file exists but cannot be parsed, EVIDENCE IS KEPT:
 * ok=false returns and the caller DOES NOT WRITE. Counting a read error as
 * silent {} and overwriting would wipe the whole info file in one move.
 */
export async function readTrackMetaRaw(
  dir: string = MUSICS_DIR,
): Promise<{ ok: boolean; record: Record<string, unknown> }> {
  let raw: string;
  try {
    const data = await fs.promises.readFile(path.join(dir, TRACK_META_FILE), "utf8");
    raw = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
  } catch (err) {
    // Only a missing file may start from zero. Any other read error keeps
    // the evidence: ok=false so the caller does NOT write.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, record: {} }; // no file: can start from zero
    }
    return { ok: false, record: {} };
  }
  if (raw.replace(/^\uFEFF/, "").trim() === "") {
    return { ok: true, record: {} }; // empty file: no data to lose
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return { ok: false, record: {} };
  }
  if (!isRecord(parsed)) return { ok: false, record: {} };
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key || key.startsWith(".") || path.basename(key) !== key || /[\x00-\x1F\x7F]/.test(key)) continue;
    record[key] = value;
  }
  return { ok: true, record };
}

export async function saveTrackMetaEntry(
  fileName: string,
  entry: TrackMetaEntry,
  dir: string = MUSICS_DIR,
): Promise<boolean> {
  try {
    let written = false;
    await withTrackMetaLock(async () => {
      const { ok, record } = await readTrackMetaRaw(dir);
      if (!ok) {
        console.error("Track info not written: info file unreadable, left untouched");
        return;
      }
      record[fileName] = entry;
      await writeTrackMeta(record, dir);
      written = true;
    }, dir);
    return written;
  } catch (err) {
    console.error("Track info not written", err);
    return false;
  }
}

export async function updateTrackMetaEntry(
  fileName: string,
  update: (current: TrackMetaEntry) => TrackMetaEntry,
  dir: string = MUSICS_DIR,
): Promise<boolean> {
  try {
    return await withTrackMetaLock(async () => {
      const { ok, record } = await readTrackMetaRaw(dir);
      if (!ok) return false;
      const current = record[fileName];
      if (!isMetaEntry(current)) return false;
      const next = update(current);
      if (!isMetaEntry(next)) return false;
      record[fileName] = next;
      await writeTrackMeta(record, dir);
      return true;
    }, dir);
  } catch {
    return false;
  }
}

export async function removeTrackMetaEntry(
  fileName: string,
  dir: string = MUSICS_DIR,
): Promise<void> {
  try {
    await withTrackMetaLock(async () => {
      const { ok, record } = await readTrackMetaRaw(dir);
      if (!ok) {
        console.error("Track info not deleted: info file unreadable, left untouched");
        return;
      }
      if (!(fileName in record)) return;
      delete record[fileName];
      await writeTrackMeta(record, dir);
    }, dir);
  } catch (err) {
    console.error("Track info not deleted", err);
  }
}

/** Grants a permanent library id once, only to proven-source downloads. */
export async function ensureTrackLibraryIds(
  dir: string = MUSICS_DIR,
): Promise<TrackMetaMap> {
  return withTrackMetaLock(async () => {
    const { ok, record } = await readTrackMetaRaw(dir);
    if (!ok) return {};
    let changed = false;
    for (const value of Object.values(record)) {
      if (!isMetaEntry(value)) continue;
      if (value.libraryId || !value.origin || !value.externalId) continue;
      value.libraryId = randomUUID();
      changed = true;
    }
    if (changed) await writeTrackMeta(record, dir);
    return readTrackMeta(dir);
  }, dir);
}

const PRUNE_COVER_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
/** Age limit so a cover currently being written never gets deleted: 5 minutes. */
const PRUNE_COVER_MIN_AGE_MS = 5 * 60 * 1000;
/** A record younger than this may belong to a transfer about to publish. */
const PRUNE_META_MIN_AGE_MS = 5 * 60 * 1000;

async function isFileIn(dir: string, name: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(path.join(dir, name));
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Cleans leftovers of hand-deleted tracks: info records without audio are
 * deleted; cover images shown by no record and sibling to no audio are
 * deleted.
 *
 * Rules (conservative):
 * - When the info file is unreadable, do NOTHING AT ALL, keep the evidence.
 * - Only records in the info file and root files with image extensions are
 *   touched; audio files are never touched.
 * - A cover being written (younger than 5 minutes) is skipped.
 * - Records slated for deletion are re-verified right before writing, so a
 *   concurrently downloading track's record never gets crushed.
 */
export function pruneOrphanedTrackData(
  dir: string = MUSICS_DIR,
): Promise<{ removedMeta: number; removedCovers: number }> {
  return withTrackMetaLock(() => pruneOrphanedTrackDataUnlocked(dir), dir);
}

async function pruneOrphanedTrackDataUnlocked(
  dir: string,
): Promise<{ removedMeta: number; removedCovers: number }> {
  const empty = { removedMeta: 0, removedCovers: 0 };
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return empty;
  }
  const present = new Set(entries);
  const audioStems = new Set<string>();
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext && !PRUNE_COVER_EXTS.has(ext)) {
      audioStems.add(name.slice(0, name.length - ext.length).toLowerCase());
    }
  }

  const first = await readTrackMetaRaw(dir);
  if (!first.ok) return empty;
  const deadKeys = Object.keys(first.record).filter((key) => !present.has(key));

  // Fresh read before writing: no intervening download may be lost.
  const fresh = await readTrackMetaRaw(dir);
  if (!fresh.ok) return empty;
  const pruneStartedAt = Date.now();
  let removedMeta = 0;
  for (const key of deadKeys) {
    const entry = fresh.record[key];
    if (!entry) continue;
    if (await isFileIn(dir, key)) continue;
    // A transfer writes meta BEFORE renaming the audio into place. A record
    // younger than the grace period belongs to that publish, not to a
    // hand-deleted track: pruning it would strip title/likes from the new
    // file the moment it lands.
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { updatedAt?: unknown }).updatedAt === "number" &&
      pruneStartedAt - (entry as { updatedAt: number }).updatedAt < PRUNE_META_MIN_AGE_MS
    ) {
      continue;
    }
    delete fresh.record[key];
    removedMeta += 1;
  }
  // References are collected after the dead records drop.
  const referencedCovers = new Set<string>();
  for (const value of Object.values(fresh.record)) {
    const cover = (value as { coverFile?: unknown }).coverFile;
    if (typeof cover === "string" && cover) referencedCovers.add(cover);
  }
  // Hands off a cover tied to another record or sitting next to its audio.
  const now = Date.now();
  let removedCovers = 0;
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    if (!PRUNE_COVER_EXTS.has(path.extname(name).toLowerCase())) continue;
    if (referencedCovers.has(name)) continue;
    const stem = name.slice(0, name.length - path.extname(name).length).toLowerCase();
    if (audioStems.has(stem)) continue;
    try {
      const stat = await fs.promises.stat(path.join(dir, name));
      if (!stat.isFile() || now - stat.mtimeMs < PRUNE_COVER_MIN_AGE_MS) continue;
      await fs.promises.unlink(path.join(dir, name));
      removedCovers += 1;
    } catch {
      // ignore
    }
  }
  if (removedMeta > 0) {
    try {
      await writeTrackMeta(fresh.record, dir);
    } catch {
      // A record that cannot be written does not count the file deleted
      return { removedMeta: 0, removedCovers };
    }
  }
  return { removedMeta, removedCovers };
}

export interface ParsedId3Tags {
  title?: string;
  artist?: string;
  album?: string;
}

/**
 * Decodes Turkish Windows-1254 / ISO-8859-9 and Latin-1 text properly.
 *
 * The 0x80-0x9F band is punctuation/symbols in Windows-1254, not the C1
 * control characters a plain Latin-1 pass would leave behind.
 */
const WINDOWS_1254_C1: Record<number, string> = {
  0x80: "€",
  0x82: "‚",
  0x83: "ƒ",
  0x84: "„",
  0x85: "…",
  0x86: "†",
  0x87: "‡",
  0x88: "ˆ",
  0x89: "‰",
  0x8a: "Š",
  0x8b: "‹",
  0x8c: "Œ",
  0x8e: "Ž",
  0x91: "‘",
  0x92: "’",
  0x93: "“",
  0x94: "”",
  0x95: "•",
  0x96: "–",
  0x97: "—",
  0x98: "˜",
  0x99: "™",
  0x9a: "š",
  0x9b: "›",
  0x9c: "œ",
  0x9e: "ž",
  0x9f: "Ÿ",
};

function decodeWindows1254OrLatin1(buf: Buffer): string {
  let res = "";
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0) break;
    switch (b) {
      case 0xD0: res += "Ğ"; break;
      case 0xF0: res += "ğ"; break;
      case 0xDD: res += "İ"; break;
      case 0xFD: res += "ı"; break;
      case 0xDE: res += "Ş"; break;
      case 0xFE: res += "ş"; break;
      default:
        res += WINDOWS_1254_C1[b] ?? String.fromCharCode(b);
    }
  }
  return res;
}

/**
 * Decodes text from an ID3 frame buffer based on ID3 encoding byte:
 * 0x00: ISO-8859-1 (with Turkish Windows-1254 / Latin-5 and UTF-8 mislabeled fallback)
 * 0x01: UTF-16 with BOM
 * 0x02: UTF-16BE without BOM
 * 0x03: UTF-8 (ID3v2.4 standard)
 */
export function decodeId3Text(buffer: Buffer, encodingByte: number): string {
  if (buffer.length === 0) return "";
  let text = "";
  if (encodingByte === 0x00) {
    try {
      const utf8Candidate = buffer.toString("utf8");
      if (!utf8Candidate.includes("\uFFFD")) {
        text = utf8Candidate;
      } else {
        text = decodeWindows1254OrLatin1(buffer);
      }
    } catch {
      text = decodeWindows1254OrLatin1(buffer);
    }
  } else if (encodingByte === 0x01) {
    if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
      const swapped = Buffer.from(buffer.subarray(2));
      swapped.swap16();
      text = swapped.toString("utf16le");
    } else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
      text = buffer.subarray(2).toString("utf16le");
    } else {
      text = buffer.toString("utf16le");
    }
  } else if (encodingByte === 0x02) {
    const swapped = Buffer.from(buffer);
    swapped.swap16();
    text = swapped.toString("utf16le");
  } else if (encodingByte === 0x03) {
    text = buffer.toString("utf8");
  } else {
    text = buffer.toString("utf8");
  }
  return text.replace(/\0+$/, "").trim();
}

/**
 * Parses ID3v2.3 and ID3v2.4 tags from a buffer, supporting UTF-8 and ISO-8859-1.
 */
export function parseId3Buffer(buffer: Buffer): ParsedId3Tags | null {
  if (buffer.length < 10) return null;
  // Header magic: "ID3"
  if (buffer[0] !== 0x49 || buffer[1] !== 0x44 || buffer[2] !== 0x33) return null;
  const majorVersion = buffer[3]; // 3 for ID3v2.3, 4 for ID3v2.4
  if (majorVersion !== 3 && majorVersion !== 4) return null;
  const flags = buffer[5];
  // Tag size is a 4-byte synchsafe integer (7 bits each)
  const tagSize =
    ((buffer[6] & 0x7f) << 21) |
    ((buffer[7] & 0x7f) << 14) |
    ((buffer[8] & 0x7f) << 7) |
    (buffer[9] & 0x7f);

  const totalHeaderSize = 10;
  const end = Math.min(buffer.length, totalHeaderSize + tagSize);
  let offset = totalHeaderSize;

  // Extended header handling
  const hasExtendedHeader = (flags & 0x40) !== 0;
  if (hasExtendedHeader && offset + 4 <= end) {
    if (majorVersion === 4) {
      const extSize =
        ((buffer[offset] & 0x7f) << 21) |
        ((buffer[offset + 1] & 0x7f) << 14) |
        ((buffer[offset + 2] & 0x7f) << 7) |
        (buffer[offset + 3] & 0x7f);
      offset += extSize;
    } else {
      const extSize = buffer.readUInt32BE(offset);
      offset += 4 + extSize;
    }
  }

  const tags: ParsedId3Tags = {};

  while (offset + 10 <= end) {
    if (buffer[offset] === 0) break; // padding encountered

    const frameId = buffer.toString("ascii", offset, offset + 4);
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;

    let frameSize = 0;
    if (majorVersion === 4) {
      // ID3v2.4 frame size is 28-bit synchsafe integer
      frameSize =
        ((buffer[offset + 4] & 0x7f) << 21) |
        ((buffer[offset + 5] & 0x7f) << 14) |
        ((buffer[offset + 6] & 0x7f) << 7) |
        (buffer[offset + 7] & 0x7f);
    } else {
      // ID3v2.3 frame size is 32-bit regular integer
      frameSize = buffer.readUInt32BE(offset + 4);
    }

    offset += 10;
    if (frameSize <= 0 || offset + frameSize > end) break;

    const frameData = buffer.subarray(offset, offset + frameSize);
    offset += frameSize;

    if (frameData.length < 1) continue;
    const encoding = frameData[0];
    const textBuffer = frameData.subarray(1);

    if (frameId === "TIT2") {
      tags.title = decodeId3Text(textBuffer, encoding);
    } else if (frameId === "TPE1") {
      tags.artist = decodeId3Text(textBuffer, encoding);
    } else if (frameId === "TALB") {
      tags.album = decodeId3Text(textBuffer, encoding);
    }
  }

  return tags;
}

/**
 * Extracts ID3v2.3 / ID3v2.4 tags directly from an audio file.
 */
export async function parseId3Tags(filePath: string): Promise<ParsedId3Tags | null> {
  try {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(65536);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead < 10) return null;
      return parseId3Buffer(buffer.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * Fallback metadata extractor that derives title, artist, and album from the file name.
 * Handles patterns such as "Artist - Title", "Artist - Album - Title", "01 - Artist - Title",
 * and decodes percent-encoded characters or replaces underscores with spaces.
 */
export function parseFilenameMetadataFallback(fileName: string): ParsedId3Tags {
  const ext = path.extname(fileName);
  let stem = fileName.slice(0, fileName.length - ext.length);

  try {
    if (stem.includes("%")) stem = decodeURIComponent(stem);
  } catch {
    // ignore decode error
  }

  stem = stem.replace(/_/g, " ").replace(/\s+/g, " ").trim();

  // Strip leading track numbers like "01 - ", "01. ", "1 - "
  const trackNumMatch = /^(\d{1,3}[\s._-]+)(.+)$/.exec(stem);
  if (trackNumMatch && trackNumMatch[2]) {
    stem = trackNumMatch[2].trim();
  }

  const parts = stem.split(/\s+-\s+/);
  if (parts.length >= 3) {
    return {
      artist: parts[0].trim(),
      album: parts[1].trim(),
      title: parts.slice(2).join(" - ").trim() || stem,
    };
  }
  if (parts.length === 2) {
    return {
      artist: parts[0].trim(),
      album: "",
      title: parts[1].trim() || stem,
    };
  }

  return {
    title: stem || "Bilinmeyen Parça",
    artist: "",
    album: "",
  };
}

/**
 * Parses Vorbis Comments (used by FLAC and OGG).
 */
export function parseVorbisComments(buffer: Buffer, offset: number, maxEnd?: number): ParsedId3Tags {
  const tags: ParsedId3Tags = {};
  const end = maxEnd !== undefined ? Math.min(buffer.length, maxEnd) : buffer.length;
  if (offset + 4 > end) return tags;

  try {
    const vendorLen = buffer.readUInt32LE(offset);
    offset += 4 + vendorLen;
    if (offset + 4 > end) return tags;

    const commentCount = buffer.readUInt32LE(offset);
    offset += 4;

    for (let i = 0; i < commentCount && offset + 4 <= end; i++) {
      const commentLen = buffer.readUInt32LE(offset);
      offset += 4;
      if (commentLen <= 0 || offset + commentLen > end) {
        offset += Math.max(0, commentLen);
        continue;
      }
      const commentStr = buffer.toString("utf8", offset, offset + commentLen);
      offset += commentLen;

      const eqIdx = commentStr.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = commentStr.slice(0, eqIdx).toUpperCase().trim();
      const val = commentStr.slice(eqIdx + 1).trim();

      if (key === "TITLE" && !tags.title) tags.title = val;
      else if ((key === "ARTIST" || key === "PERFORMER") && !tags.artist) tags.artist = val;
      else if (key === "ALBUM" && !tags.album) tags.album = val;
    }
  } catch {
    // Malformed Vorbis comment packet
  }

  return tags;
}

/**
 * Parses FLAC STREAMINFO block (for duration) and VORBIS_COMMENT block (for metadata).
 */
export function parseFlacHeader(buffer: Buffer): { tags?: ParsedId3Tags; duration?: number } {
  if (buffer.length < 42) return {};
  let offset = 0;
  // If ID3v2 is prepended
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
    const id3Size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    offset = 10 + id3Size;
    if (offset + 4 > buffer.length) return {};
  }
  if (buffer.toString("ascii", offset, offset + 4) !== "fLaC") return {};
  offset += 4;

  let duration: number | undefined;
  let tags: ParsedId3Tags = {};

  while (offset + 4 <= buffer.length) {
    const headerByte = buffer[offset];
    const isLast = (headerByte & 0x80) !== 0;
    const blockType = headerByte & 0x7f;
    const blockLength = (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3];
    offset += 4;

    if (blockType === 0 && blockLength >= 34 && offset + 34 <= buffer.length) {
      // STREAMINFO block
      const b10 = buffer[offset + 10];
      const b11 = buffer[offset + 11];
      const b12 = buffer[offset + 12];
      const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);

      const b13 = buffer[offset + 13];
      const b14 = buffer[offset + 14];
      const b15 = buffer[offset + 15];
      const b16 = buffer[offset + 16];
      const b17 = buffer[offset + 17];
      // 36-bit totalSamples. `b14 << 24` is a signed 32-bit shift, so a
      // value above 2^31 samples became negative or lost 2^32; multiply instead.
      const totalSamples =
        (b13 & 0x0f) * 0x100000000 +
        b14 * 0x1000000 +
        b15 * 0x10000 +
        b16 * 0x100 +
        b17;

      if (sampleRate > 0 && totalSamples > 0) {
        duration = Math.round((totalSamples / sampleRate) * 100) / 100;
      }
    } else if (blockType === 4 && offset + blockLength <= buffer.length) {
      // VORBIS_COMMENT block
      const parsedTags = parseVorbisComments(buffer, offset, offset + blockLength);
      tags = { ...tags, ...parsedTags };
    }

    offset += blockLength;
    if (isLast) break;
  }

  return { tags: Object.keys(tags).length > 0 ? tags : undefined, duration };
}

/**
 * Parses M4A atoms (mvhd for duration, ilst for title/artist/album).
 */
export function parseM4aHeader(buffer: Buffer): { tags?: ParsedId3Tags; duration?: number } {
  let duration: number | undefined;
  const tags: ParsedId3Tags = {};

  function walkAtoms(start: number, end: number, depth = 0): void {
    if (depth > 12) return;
    let pos = start;
    while (pos + 8 <= end) {
      const atomSize = buffer.readUInt32BE(pos);
      const atomType = buffer.toString("ascii", pos + 4, pos + 8);
      let effectiveSize = atomSize;
      let headerSize = 8;
      if (atomSize === 1 && pos + 16 <= end) {
        effectiveSize = Number(buffer.readBigUInt64BE(pos + 8));
        headerSize = 16;
      } else if (atomSize === 0) {
        effectiveSize = end - pos;
      }

      if (effectiveSize < headerSize || pos + effectiveSize > end) break;

      const dataStart = pos + headerSize;
      const dataEnd = pos + effectiveSize;

      if (atomType === "mvhd" && dataStart + 20 <= dataEnd) {
        const version = buffer[dataStart];
        if (version === 0 && dataStart + 20 <= dataEnd) {
          const timescale = buffer.readUInt32BE(dataStart + 12);
          const dur = buffer.readUInt32BE(dataStart + 16);
          if (timescale > 0 && dur > 0) {
            duration = Math.round((dur / timescale) * 100) / 100;
          }
        } else if (version === 1 && dataStart + 32 <= dataEnd) {
          const timescale = buffer.readUInt32BE(dataStart + 20);
          const dur = Number(buffer.readBigUInt64BE(dataStart + 24));
          if (timescale > 0 && dur > 0) {
            duration = Math.round((dur / timescale) * 100) / 100;
          }
        }
      } else if (["moov", "udta", "trak", "mdia"].includes(atomType)) {
        walkAtoms(dataStart, dataEnd, depth + 1);
      } else if (atomType === "meta") {
        const metaStart = dataStart + 4 <= dataEnd ? dataStart + 4 : dataStart;
        walkAtoms(metaStart, dataEnd, depth + 1);
      } else if (atomType === "ilst") {
        parseIlst(dataStart, dataEnd);
      }

      pos += effectiveSize;
    }
  }

  function parseIlst(start: number, end: number): void {
    let pos = start;
    while (pos + 8 <= end) {
      const size = buffer.readUInt32BE(pos);
      const fourcc = buffer.toString("ascii", pos + 4, pos + 8);
      if (size < 8 || pos + size > end) break;

      let childPos = pos + 8;
      while (childPos + 8 <= pos + size) {
        const childSize = buffer.readUInt32BE(childPos);
        const childType = buffer.toString("ascii", childPos + 4, childPos + 8);
        if (childSize < 8 || childPos + childSize > pos + size) break;

        if (childType === "data" && childSize > 16) {
          const text = buffer.toString("utf8", childPos + 16, childPos + childSize).replace(/\0+$/, "").trim();
          if (fourcc === "\xa9nam" || fourcc === "titl") tags.title = text;
          else if (fourcc === "\xa9ART" || fourcc === "aART" || fourcc === "perf") tags.artist = text;
          else if (fourcc === "\xa9alb" || fourcc === "album") tags.album = text;
        }
        childPos += childSize;
      }

      pos += size;
    }
  }

  try {
    walkAtoms(0, buffer.length);
  } catch {
    // Malformed M4A atom tree
  }

  return { tags: Object.keys(tags).length > 0 ? tags : undefined, duration };
}

/**
 * Parses OGG Vorbis / Opus pages for tags and duration.
 *
 * `sampleRateHint` / `preSkipHint` let a caller that read the head
 * identification header interpret a separate tail scan.
 */
export function parseOggHeader(
  buffer: Buffer,
  _fileSize?: number,
  sampleRateHint?: number,
  preSkipHint?: number,
): { tags?: ParsedId3Tags; duration?: number; sampleRate?: number; preSkip?: number } {
  let tags: ParsedId3Tags = {};
  let duration: number | undefined;
  let sampleRate = sampleRateHint && sampleRateHint > 0 ? sampleRateHint : 0;
  let preSkip = preSkipHint && preSkipHint > 0 ? preSkipHint : 0;
  let lastGranule = 0;

  let offset = 0;
  try {
    while (offset + 27 <= buffer.length) {
      if (buffer.toString("ascii", offset, offset + 4) !== "OggS") {
        const nextSync = buffer.indexOf("OggS", offset + 1);
        if (nextSync === -1 || nextSync + 27 > buffer.length) break;
        offset = nextSync;
      }
      const granulePos = Number(buffer.readBigInt64LE(offset + 6));
      const numSegments = buffer[offset + 26];
      const pageDataOffset = offset + 27 + numSegments;
      let pageDataLength = 0;
      for (let s = 0; s < numSegments && offset + 27 + s < buffer.length; s++) {
        pageDataLength += buffer[offset + 27 + s];
      }
      const pageEnd = pageDataOffset + pageDataLength;
      if (pageEnd > buffer.length) break;

      if (pageDataOffset + 7 <= pageEnd) {
        const header7 = buffer.toString("ascii", pageDataOffset, pageDataOffset + 7);
        if (header7 === "\x01vorbis") {
          // Vorbis identification header: sample rate is bytes 12-15.
          if (pageDataOffset + 16 <= pageEnd) {
            const rate = buffer.readUInt32LE(pageDataOffset + 12);
            if (rate > 0) sampleRate = rate;
          }
        } else if (header7 === "\x03vorbis") {
          const parsed = parseVorbisComments(buffer, pageDataOffset + 7, pageEnd);
          tags = { ...tags, ...parsed };
        }
      }
      if (pageDataOffset + 8 <= pageEnd) {
        const header8 = buffer.toString("ascii", pageDataOffset, pageDataOffset + 8);
        if (header8 === "OpusHead") {
          // Opus granules always use 48 kHz. The pre-skip is the number of
          // leading samples that are not part of the decoded output.
          sampleRate = 48000;
          if (pageDataOffset + 12 <= pageEnd) {
            preSkip = buffer.readUInt16LE(pageDataOffset + 10);
          }
        } else if (header8 === "OpusTags") {
          const parsed = parseVorbisComments(buffer, pageDataOffset + 8, pageEnd);
          tags = { ...tags, ...parsed };
        }
      }

      // Duration comes from the last completed granule, not the first page
      // that happens to have a positive one.
      if (granulePos > 0) lastGranule = granulePos;
      offset = pageEnd;
    }
  } catch {
    // Malformed Ogg stream
  }

  const rate = sampleRate > 0 ? sampleRate : 48000;
  if (lastGranule > 0) {
    const samples = Math.max(0, lastGranule - (preSkip > 0 ? preSkip : 0));
    duration = Math.round((samples / rate) * 100) / 100;
  }

  return {
    tags: Object.keys(tags).length > 0 ? tags : undefined,
    duration,
    sampleRate: sampleRate > 0 ? sampleRate : undefined,
    preSkip: preSkip > 0 ? preSkip : undefined,
  };
}

/**
 * Parses WAV RIFF headers, fmt chunk (duration), and LIST INFO / id3 chunks.
 */
export function parseWavHeader(buffer: Buffer, fileSize?: number): { tags?: ParsedId3Tags; duration?: number } {
  if (buffer.length < 12) return {};
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    return {};
  }

  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let dataSize = 0;
  const tags: ParsedId3Tags = {};

  try {
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.toString("ascii", offset, offset + 4);
      const chunkSize = buffer.readUInt32LE(offset + 4);
      offset += 8;

      if (chunkId === "fmt " && chunkSize >= 16 && offset + 16 <= buffer.length) {
        sampleRate = buffer.readUInt32LE(offset + 4);
        byteRate = buffer.readUInt32LE(offset + 8);
        blockAlign = buffer.readUInt16LE(offset + 12);
      } else if (chunkId === "data") {
        dataSize = chunkSize;
      } else if (chunkId === "LIST" && chunkSize >= 4 && offset + 4 <= buffer.length) {
        const listType = buffer.toString("ascii", offset, offset + 4);
        if (listType === "INFO") {
          let infoOffset = offset + 4;
          const infoEnd = offset + chunkSize;
          while (infoOffset + 8 <= infoEnd && infoOffset + 8 <= buffer.length) {
            const subId = buffer.toString("ascii", infoOffset, infoOffset + 4);
            const subSize = buffer.readUInt32LE(infoOffset + 4);
            infoOffset += 8;
            if (infoOffset + subSize <= buffer.length && subSize > 0) {
              const text = buffer.toString("utf8", infoOffset, infoOffset + subSize).replace(/\0+$/, "").trim();
              if (subId === "INAM") tags.title = text;
              else if (subId === "IART") tags.artist = text;
              else if (subId === "IPRD") tags.album = text;
            }
            infoOffset += subSize + (subSize % 2);
          }
        }
      } else if ((chunkId === "id3 " || chunkId === "ID3 ") && offset + chunkSize <= buffer.length) {
        const id3Tags = parseId3Buffer(buffer.subarray(offset, offset + chunkSize));
        if (id3Tags) {
          if (id3Tags.title) tags.title = id3Tags.title;
          if (id3Tags.artist) tags.artist = id3Tags.artist;
          if (id3Tags.album) tags.album = id3Tags.album;
        }
      }

      offset += chunkSize + (chunkSize % 2);
    }
  } catch {
    // Malformed WAV chunk structure
  }

  let duration: number | undefined;
  const effectiveDataSize = dataSize > 0 ? dataSize : (fileSize && fileSize > 44 ? fileSize - 44 : 0);
  if (byteRate > 0 && effectiveDataSize > 0) {
    duration = Math.round((effectiveDataSize / byteRate) * 100) / 100;
  } else if (sampleRate > 0 && blockAlign > 0 && effectiveDataSize > 0) {
    duration = Math.round((effectiveDataSize / (sampleRate * blockAlign)) * 100) / 100;
  }

  return { tags: Object.keys(tags).length > 0 ? tags : undefined, duration };
}

/**
 * Universal metadata extractor for FLAC, M4A, OGG, WAV, and MP3 files.
 * Falls back to clean title and artist parsing from the file name if metadata
 * is missing or header is damaged.
 */
export async function parseAudioFileMetadata(filePath: string): Promise<ParsedId3Tags> {
  const fallback = parseFilenameMetadataFallback(path.basename(filePath));
  try {
    const handle = await fs.promises.open(filePath, "r");
    let buffer: Buffer;
    let statSize = 0;
    try {
      const stat = await handle.stat();
      statSize = stat.size;
      buffer = Buffer.alloc(Math.min(131072, Math.max(1024, statSize)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      buffer = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }

    if (buffer.length < 10) return fallback;

    const ext = path.extname(filePath).toLowerCase();

    // 1. Standard ID3 check (MP3 or ID3-tagged files)
    if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
      const id3 = parseId3Buffer(buffer);
      if (id3?.title) {
        return {
          title: id3.title,
          artist: id3.artist || fallback.artist || "",
          album: id3.album || "",
        };
      }
    }

    // 2. FLAC
    if (ext === ".flac" || buffer.toString("ascii", 0, 4) === "fLaC") {
      const flac = parseFlacHeader(buffer);
      if (flac.tags?.title) {
        return {
          title: flac.tags.title,
          artist: flac.tags.artist || fallback.artist || "",
          album: flac.tags.album || "",
        };
      }
    }

    // 3. M4A / AAC
    if (ext === ".m4a" || ext === ".aac" || buffer.indexOf("ftyp") !== -1 || buffer.indexOf("moov") !== -1) {
      const m4a = parseM4aHeader(buffer);
      if (m4a.tags?.title) {
        return {
          title: m4a.tags.title,
          artist: m4a.tags.artist || fallback.artist || "",
          album: m4a.tags.album || "",
        };
      }
    }

    // 4. OGG / Opus / Vorbis
    if (ext === ".ogg" || ext === ".oga" || ext === ".opus" || buffer.toString("ascii", 0, 4) === "OggS") {
      const ogg = parseOggHeader(buffer, statSize);
      if (ogg.tags?.title) {
        return {
          title: ogg.tags.title,
          artist: ogg.tags.artist || fallback.artist || "",
          album: ogg.tags.album || "",
        };
      }
    }

    // 5. WAV
    if (ext === ".wav" || (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE")) {
      const wav = parseWavHeader(buffer, statSize);
      if (wav.tags?.title) {
        return {
          title: wav.tags.title,
          artist: wav.tags.artist || fallback.artist || "",
          album: wav.tags.album || "",
        };
      }
    }
  } catch {
    // File unreadable or corrupt, return filename fallback
  }

  return fallback;
}

/**
 * Native duration fallback reader for FLAC, M4A, OGG, and WAV.
 * Used when ffmpeg is unavailable, fails, or when headers have partial corruption.
 */
export async function getAudioDurationFallback(filePath: string): Promise<number | undefined> {
  try {
    const handle = await fs.promises.open(filePath, "r");
    const ext = path.extname(filePath).toLowerCase();
    let buffer: Buffer;
    let tail: Buffer | null = null;
    let statSize = 0;
    try {
      const stat = await handle.stat();
      statSize = stat.size;
      buffer = Buffer.alloc(Math.min(131072, Math.max(1024, statSize)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      buffer = buffer.subarray(0, bytesRead);
      // Ogg duration lives in the last page's granule, which is usually past
      // the head buffer. Read the tail too; the parser finds the first full
      // page sync inside it. Other containers keep their header-only read.
      const isOgg = ext === ".ogg" || ext === ".oga" || ext === ".opus" ||
        buffer.toString("ascii", 0, 4) === "OggS";
      if (isOgg && statSize > buffer.length) {
        const tailSize = Math.min(131072, statSize);
        const tailBuffer = Buffer.alloc(tailSize);
        const { bytesRead: tailRead } = await handle.read(tailBuffer, 0, tailSize, statSize - tailSize);
        tail = tailBuffer.subarray(0, tailRead);
      }
    } finally {
      await handle.close();
    }

    if (buffer.length < 12) return undefined;

    if (ext === ".wav" || (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE")) {
      const wav = parseWavHeader(buffer, statSize);
      if (wav.duration && wav.duration > 0) return wav.duration;
    }

    if (ext === ".flac" || buffer.toString("ascii", 0, 4) === "fLaC") {
      const flac = parseFlacHeader(buffer);
      if (flac.duration && flac.duration > 0) return flac.duration;
    }

    if (ext === ".m4a" || ext === ".aac" || buffer.indexOf("ftyp") !== -1 || buffer.indexOf("moov") !== -1) {
      const m4a = parseM4aHeader(buffer);
      if (m4a.duration && m4a.duration > 0) return m4a.duration;
    }

    if (ext === ".ogg" || ext === ".oga" || ext === ".opus" || buffer.toString("ascii", 0, 4) === "OggS") {
      const ogg = parseOggHeader(buffer, statSize);
      let duration = ogg.duration;
      if (tail) {
        const tailOgg = parseOggHeader(tail, statSize, ogg.sampleRate, ogg.preSkip);
        if (tailOgg.duration && tailOgg.duration > 0) duration = tailOgg.duration;
      }
      if (duration && duration > 0) return duration;
    }
  } catch {
    // ignore
  }

  return undefined;
}

/**
 * Reconciles metadata in Musics with disk:
 * 1. Matches renamed files (transfers metadata, records previousFileNames).
 * 2. Purges metadata of files confirmed deleted from disk.
 * 3. Populates ID3 tags for untagged disk files.
 */
export async function reconcileTrackMetaWithDisk(
  dir: string = MUSICS_DIR,
): Promise<{ remapped: Record<string, string>; deletedFileNames: string[] }> {
  return withTrackMetaLock(async () => {
    const remapped: Record<string, string> = {};
    const deletedFileNames: string[] = [];

    let entries: string[];
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      return { remapped, deletedFileNames };
    }

    const diskAudioFiles = new Set<string>();
    const audioExts = new Set([".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac"]);
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const ext = path.extname(name).toLowerCase();
      if (audioExts.has(ext)) {
        diskAudioFiles.add(name);
      }
    }

    const { ok, record } = await readTrackMetaRaw(dir);
    if (!ok) return { remapped, deletedFileNames };

    const deadRecords: string[] = [];
    const unmatchedDiskFiles: string[] = [];

    for (const key of Object.keys(record)) {
      if (!diskAudioFiles.has(key)) {
        deadRecords.push(key);
      }
    }

    for (const file of diskAudioFiles) {
      if (!(file in record)) {
        unmatchedDiskFiles.push(file);
      }
    }

    let changed = false;

    // Renamed file matching: match unmatched disk files against dead records
    for (const unmatched of [...unmatchedDiskFiles]) {
      const unmatchedStem = path.basename(unmatched, path.extname(unmatched)).toLowerCase();
      const tags = await parseAudioFileMetadata(path.join(dir, unmatched));

      let matchedDeadKey: string | null = null;

      for (const deadKey of deadRecords) {
        const deadMeta = record[deadKey] as TrackMetaEntry | undefined;
        if (!deadMeta) continue;

        // 1. Match by ID3 tags (title + artist)
        if (
          tags?.title &&
          deadMeta.title &&
          tags.title.toLowerCase() === deadMeta.title.toLowerCase() &&
          (!tags.artist || !deadMeta.artist || tags.artist.toLowerCase() === deadMeta.artist.toLowerCase())
        ) {
          matchedDeadKey = deadKey;
          break;
        }

        // 2. Match by stem (e.g. extension changed or slight normalization)
        const deadStem = path.basename(deadKey, path.extname(deadKey)).toLowerCase();
        if (deadStem === unmatchedStem) {
          matchedDeadKey = deadKey;
          break;
        }

        // 3. Match by previousFileNames
        if (deadMeta.previousFileNames?.includes(unmatched)) {
          matchedDeadKey = deadKey;
          break;
        }
      }

      if (matchedDeadKey) {
        const deadMeta = record[matchedDeadKey] as TrackMetaEntry;
        const previousFileNames = Array.from(
          new Set([...(deadMeta.previousFileNames ?? []), matchedDeadKey]),
        );

        record[unmatched] = {
          ...deadMeta,
          previousFileNames,
          updatedAt: Date.now(),
        };
        delete record[matchedDeadKey];

        const stableId = deadMeta.libraryId ? `download-${deadMeta.libraryId}` : `disk-${unmatched}`;
        remapped[`disk-${matchedDeadKey}`] = stableId;
        remapped[`disk-${unmatched}`] = stableId;

        deadRecords.splice(deadRecords.indexOf(matchedDeadKey), 1);
        unmatchedDiskFiles.splice(unmatchedDiskFiles.indexOf(unmatched), 1);
        changed = true;
      } else if (tags?.title) {
        // New file with ID3 tags: create a metadata entry so it has proper title/artist
        record[unmatched] = {
          title: tags.title,
          artist: tags.artist || "",
          album: tags.album || "",
          updatedAt: Date.now(),
        };
        changed = true;
      }
    }

    // Deleted file cleanup: purge remaining dead records
    for (const deadKey of deadRecords) {
      if (await isFileIn(dir, deadKey)) continue;
      delete record[deadKey];
      deletedFileNames.push(deadKey);
      changed = true;
    }

    // Map known disk files with stable libraryIds so playlists/likes use stable IDs
    for (const [file, val] of Object.entries(record)) {
      if (diskAudioFiles.has(file) && isMetaEntry(val) && val.libraryId) {
        remapped[`disk-${file}`] = `download-${val.libraryId}`;
      }
    }

    if (changed) {
      await writeTrackMeta(record, dir);
    }

    return { remapped, deletedFileNames };
  }, dir);
}
