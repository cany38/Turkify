import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { MUSICS_DIR } from "../../../../lib/musics-dir";
import { ensureTrackLibraryIds, pruneOrphanedTrackData, readTrackMeta } from "../../../../lib/track-meta";
import { readCodecMigrationLegacyNames } from "../../../../lib/codec-migration";
import { inspectAudioFile } from "../../../../lib/external-audio";
import { randomUUID } from "node:crypto";

export const dynamic = "force-dynamic";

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
]);

// Lists audio files at Musics root, newest first.
export async function GET() {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(MUSICS_DIR, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return NextResponse.json([]);
    return NextResponse.json({ error: "Liste okunamadı." }, { status: 500 });
  }

  // A read-only list must not fail when the info-file write fails (locked
  // file, read-only folder): the records are read as they are instead.
  const [meta, migrationLegacyNames] = await Promise.all([
    ensureTrackLibraryIds().catch(() => readTrackMeta(MUSICS_DIR)),
    readCodecMigrationLegacyNames(MUSICS_DIR),
  ]);
  void pruneOrphanedTrackData().catch(() => undefined);

  const items: {
    duration: number;
    fileName: string;
    title: string;
    artist: string;
    album: string;
    origin?: "spotify" | "youtube";
    coverFile?: string;
    externalId?: string;
    libraryId?: string;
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
        try {
          duration = (await inspectAudioFile(path.join(MUSICS_DIR, fileName))).duration ?? 0;
        } catch {
        }
      }
      if (duration > 0) durations[fileName] = { size: stat.size, modifiedAt: stat.mtimeMs, duration };
      const rawExt = path.extname(fileName);
      const stem = fileName.slice(0, fileName.length - rawExt.length);
      const entryMeta = meta[fileName];
      let coverFile: string | undefined;
      const candidate = entryMeta?.coverFile;
      if (candidate) {
        try {
          const coverStat = await fs.promises.stat(path.join(MUSICS_DIR, candidate));
          if (coverStat.isFile()) coverFile = candidate;
        } catch {
        }
      }
      if (!coverFile) {
        for (const imageExt of [".jpg", ".jpeg", ".png", ".webp"]) {
          try {
            const siblingStat = await fs.promises.stat(path.join(MUSICS_DIR, `${stem}${imageExt}`));
            if (siblingStat.isFile()) {
              coverFile = `${stem}${imageExt}`;
              break;
            }
          } catch {
          }
        }
      }
      items.push({
        duration,
        fileName,
        title: entryMeta?.title || stem,
        artist: entryMeta?.artist ?? "",
        album: entryMeta?.album ?? "",
        ...(entryMeta?.origin ? { origin: entryMeta.origin } : {}),
        ...(coverFile ? { coverFile } : {}),
        ...(entryMeta?.externalId ? { externalId: entryMeta.externalId } : {}),
        ...(entryMeta?.libraryId ? { libraryId: entryMeta.libraryId } : {}),
        ...(entryMeta?.libraryId
          ? {
              previousFileNames: Array.from(
                new Set([
                  ...(entryMeta.previousFileNames ?? []),
                  ...(migrationLegacyNames[entryMeta.libraryId] ?? []),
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
    } finally {
      await fs.promises.unlink(temporary).catch(() => undefined);
    }
  }
  return NextResponse.json(items);
}
