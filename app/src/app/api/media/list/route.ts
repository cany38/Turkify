import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { MUSICS_DIR } from "../../../../lib/musics-dir";
import { ensureTrackLibraryIds, pruneOrphanedTrackData, readTrackMeta } from "../../../../lib/track-meta";
import { legacyNamesFor, readCodecMigrationLegacyNames } from "../../../../lib/codec-migration";
import { inspectAudioFile } from "../../../../lib/external-audio";
import { VIDEO_EXTENSIONS } from "../../../../lib/podcast";
import {
  ALLOWED_MEDIA_EXTENSIONS,
  AUDIO_MEDIA_EXTENSIONS,
  VIDEO_MEDIA_EXTENSIONS,
} from "../../../../lib/media-formats";
import { randomUUID } from "node:crypto";

export const dynamic = "force-dynamic";

// Video podcasts land in the same folder; the player reads their audio track
// and the rows wear a video-quality badge. The list carries the wide video
// set so a hand-added video shows up too.
const VIDEO_EXT = new Set<string>([...VIDEO_EXTENSIONS, ...VIDEO_MEDIA_EXTENSIONS]);
// A `.webm` is usually the audio-only opus download; only its record (a
// videoHeight) can tell it apart from a video, so the extension alone is not
// enough for that one.
const VIDEO_BY_EXT = new Set<string>(Array.from(VIDEO_EXT).filter((extension) => extension !== ".webm"));
const ALLOWED_EXT = new Set([...ALLOWED_MEDIA_EXTENSIONS, ...AUDIO_MEDIA_EXTENSIONS, ...VIDEO_EXT]);

/**
 * Derives title/artist/album from a file name when no info record exists.
 * Handles "Artist - Title", "Artist - Album - Title", "01 - Artist - Title",
 * percent-encoded names and underscores. The Windows build keeps this in
 * track-meta; the list needs the same fallback so a recordless file shows its
 * real name instead of the raw stem.
 */
function parseFilenameMetadataFallback(fileName: string): {
  title: string;
  artist: string;
  album: string;
} {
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
    return { artist: parts[0].trim(), album: "", title: parts[1].trim() || stem };
  }

  return { title: stem || "Bilinmeyen Parça", artist: "", album: "" };
}

/**
 * Lists the audio files at the root of the `Musics` folder.
 *
 * One source folder; hand-dropped files show here too. No descending into
 * subfolders, results sort by `modifiedAt` descending (newest on top).
 *
 * A track with an info-file record arrives with title/artist/album/source
 * and cover file name; a recordless file derives from its file name.
 */
export async function GET() {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(MUSICS_DIR, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // A missing folder returns an empty array, not an error.
    if (code === "ENOENT") return NextResponse.json([]);
    return NextResponse.json({ error: "Liste okunamadı." }, { status: 500 });
  }

  // A read-only list must not fail when the info-file write fails (locked
  // file, read-only folder): the records are read as they are instead.
  const [meta, migrationLegacyNames] = await Promise.all([
    ensureTrackLibraryIds().catch(() => readTrackMeta(MUSICS_DIR)),
    readCodecMigrationLegacyNames(MUSICS_DIR),
  ]);
  // Dead records and orphan covers of hand-deleted tracks must not pile up;
  // every list read prunes them silently. Audio files are never touched.
  void pruneOrphanedTrackData().catch(() => undefined);

  const items: {
    duration: number;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    origin?: "spotify" | "youtube" | "instagram";
    coverFile?: string;
    externalId?: string;
    libraryId?: string;
    podcast?: true;
    videoHeight?: number;
    /** The file carries a picture, even without a video-quality record. */
    video?: true;
    previousFileNames?: string[];
    previousLibraryIds?: string[];
    size: number;
    modifiedAt: number;
  }[] = [];
  const cachePath = path.join(MUSICS_DIR, ".turkify-durations.json");
  let cached: Record<string, { size: number; modifiedAt: number; duration: number }> = {};
  try {
    const parsed = JSON.parse(await fs.promises.readFile(cachePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cached = parsed;
  } catch {
    // Missing or damaged cache is rebuilt from audio, never from guessed metadata.
  }
  const durations: typeof cached = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fileName = entry.name;
    if (fileName.startsWith(".")) continue;
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) continue;
    try {
      const stat = await fs.promises.stat(path.join(MUSICS_DIR, fileName));
      if (!stat.isFile()) continue;
      const known = cached[fileName];
      let duration = known?.size === stat.size && known.modifiedAt === stat.mtimeMs && Number.isFinite(known.duration) && known.duration > 0
        ? known.duration : 0;
      if (!duration) {
        // ffmpeg may be missing or fail on a hand-dropped file; a failed probe
        // leaves the duration at 0 and must never fail the whole list.
        duration = await inspectAudioFile(path.join(MUSICS_DIR, fileName))
          .then((info) => info.duration ?? 0)
          .catch(() => 0);
      }
      if (duration > 0) durations[fileName] = { size: stat.size, modifiedAt: stat.mtimeMs, duration };
      const rawExt = path.extname(fileName);
      const stem = fileName.slice(0, fileName.length - rawExt.length);
      const entryMeta = meta[fileName];
      // Before trusting the cover file name, check it really stands there;
      // a hand-deleted one shows the backup cover, never a broken image.
      let coverFile: string | undefined;
      const candidate = entryMeta?.coverFile;
      if (candidate) {
        try {
          const coverStat = await fs.promises.stat(path.join(MUSICS_DIR, candidate));
          if (coverStat.isFile()) coverFile = candidate;
        } catch {
          // missing, the backup cover steps in
        }
      }
      // No record, but a same-named image sits next to the audio (like a cover
      // the downloader left): use it, so earlier downloads get their cover too.
      if (!coverFile) {
        for (const imageExt of [".jpg", ".jpeg", ".png", ".webp"]) {
          try {
            const siblingStat = await fs.promises.stat(path.join(MUSICS_DIR, `${stem}${imageExt}`));
            if (siblingStat.isFile()) {
              coverFile = `${stem}${imageExt}`;
              break;
            }
          } catch {
            // no such extension, try the next
          }
        }
      }
      const fallbackMeta = parseFilenameMetadataFallback(fileName);
      items.push({
        duration,
        fileName,
        title: entryMeta?.title || fallbackMeta.title || stem,
        artist: entryMeta?.artist || fallbackMeta.artist || "",
        album: entryMeta?.album || fallbackMeta.album || "",
        ...(entryMeta?.origin ? { origin: entryMeta.origin } : {}),
        ...(coverFile ? { coverFile } : {}),
        ...(entryMeta?.externalId ? { externalId: entryMeta.externalId } : {}),
        ...(entryMeta?.libraryId ? { libraryId: entryMeta.libraryId } : {}),
        ...(entryMeta?.podcast ? { podcast: true as const } : {}),
        ...(entryMeta?.videoHeight ? { videoHeight: entryMeta.videoHeight } : {}),
        ...(VIDEO_BY_EXT.has(ext) || entryMeta?.videoHeight || entryMeta?.video ? { video: true as const } : {}),
        ...(entryMeta?.libraryId
          ? {
              previousFileNames: Array.from(
                new Set([
                  ...(entryMeta.previousFileNames ?? []),
                  ...legacyNamesFor(migrationLegacyNames, entryMeta.libraryId),
                ]),
              ),
            }
          : {}),
        ...(entryMeta?.previousLibraryIds?.length
          ? { previousLibraryIds: entryMeta.previousLibraryIds }
          : {}),
        size: stat.size,
        modifiedAt: stat.mtimeMs,
      });
    } catch {
      // Skip an unreadable file, never break the list.
      continue;
    }
  }

  items.sort((a, b) => b.modifiedAt - a.modifiedAt);
  if (JSON.stringify(durations) !== JSON.stringify(cached)) {
    const temporary = `${cachePath}.${randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(durations));
      await fs.promises.rename(temporary, cachePath);
    } catch {
      // Cache persistence is optional; durations are still returned to the client.
    } finally {
      await fs.promises.unlink(temporary).catch(() => undefined);
    }
  }
  return NextResponse.json(items);
}
