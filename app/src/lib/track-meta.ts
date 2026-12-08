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
