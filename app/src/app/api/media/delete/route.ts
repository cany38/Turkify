import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { MUSICS_DIR } from "../../../../lib/musics-dir";
import { ALLOWED_MEDIA_EXTENSIONS } from "../../../../lib/media-formats";
import { isSafeCoverFileName, readTrackMetaRaw, withTrackMetaLock, writeTrackMeta } from "../../../../lib/track-meta";
import { hostOnlyRejection } from "../../../../lib/lan-guard";

export const dynamic = "force-dynamic";

/** A cover written moments ago may belong to an upload still in flight. */
const COVER_DELETE_MIN_AGE_MS = 5 * 60 * 1000;

function asMetaRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sameMetaRecord(a: unknown, b: unknown): boolean {
  const left = asMetaRecord(a);
  const right = asMetaRecord(b);
  if (!left || !right) return left === right;
  return (
    left.updatedAt === right.updatedAt &&
    left.coverFile === right.coverFile &&
    left.libraryId === right.libraryId &&
    left.title === right.title &&
    left.artist === right.artist
  );
}

function hasCoverReference(meta: Record<string, unknown>, coverFile: string): boolean {
  const target = coverFile.toLowerCase();
  return Object.values(meta).some((value) => {
    const entry = asMetaRecord(value);
    return typeof entry?.coverFile === "string" && entry.coverFile.toLowerCase() === target;
  });
}

/**
 * Deletes one file from the `Musics` folder.
 *
 * Body `{ fileName }`; plain file names only, no path traversal.
 */
export async function POST(request: NextRequest) {
  // A delete belongs to the machine: a paired phone must not be able to
  // empty the library through the API.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;

  // A cross-site page must not delete from the library either; the request
  // has to come from this server's own origin.
  const host = request.headers.get("host") ?? "";
  const origin = request.headers.get("origin");
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) {
    return NextResponse.json({ error: "Yetkisiz CSRF isteği." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Geçersiz istek gövdesi." }, { status: 400 });
  }

  const record = (body ?? {}) as Record<string, unknown>;
  const rawName = typeof record.fileName === "string" ? record.fileName.trim() : "";
  if (!rawName) {
    return NextResponse.json({ error: "Dosya adı gerekli." }, { status: 400 });
  }

  // Plain file name only: no folder traversal, no absolute paths.
  const fileName = path.basename(rawName);
  if (fileName !== rawName || fileName.startsWith(".")) {
    return NextResponse.json({ error: "Geçersiz dosya adı." }, { status: 400 });
  }

  const ext = path.extname(fileName).toLowerCase();
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    return NextResponse.json({ error: "Desteklenmeyen dosya türü." }, { status: 400 });
  }

  const target = path.join(MUSICS_DIR, fileName);
  try {
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) throw new Error("not a file");
  } catch {
    return NextResponse.json({ error: "Dosya bulunamadı." }, { status: 404 });
  }

  // Serialize with metadata writers (uploads/downloads save through the same
  // lock). The audio unlink and the metadata/cover cleanup are one critical
  // section, so a concurrent upload cannot have its fresh record or cover
  // removed by this delete.
  return withTrackMetaLock(async () => {
    const before = await readTrackMetaRaw();
    const beforeEntry = before.ok ? asMetaRecord(before.record[fileName]) : null;
    // Metadata is editable on disk: only a plain image file name may be
    // unlinked as a cover, never another track's audio or a dotfile.
    const rawCover = beforeEntry?.coverFile;
    const coverFile =
      isSafeCoverFileName(rawCover) && rawCover.toLowerCase() !== fileName.toLowerCase()
        ? rawCover
        : undefined;

    try {
      await fs.promises.unlink(target);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ error: `Silinemedi: ${msg.slice(0, 200)}` }, { status: 500 });
    }

    // If the info file could not be read, keep the evidence and leave the
    // metadata/cover alone; the audio itself is already gone.
    if (!before.ok) return NextResponse.json({ deleted: true });

    // Re-read after the audio is gone. A writer that replaced the record while
    // this delete was queued must not have its new metadata removed.
    const after = await readTrackMetaRaw();
    if (!after.ok) return NextResponse.json({ deleted: true });
    const current = after.record;
    const currentEntry = asMetaRecord(current[fileName]);
    if (beforeEntry && sameMetaRecord(currentEntry, beforeEntry)) {
      delete current[fileName];
      try {
        await writeTrackMeta(current);
      } catch {
        // The audio is gone; a failed metadata write must not take the cover
        // of a record that may still reference it.
        return NextResponse.json({ deleted: true });
      }
    }

    // Only remove a cover no current record references. A freshly written
    // cover may belong to an upload whose metadata is still in flight, so
    // leave young files for the normal orphan cleanup instead.
    if (coverFile && !hasCoverReference(current, coverFile)) {
      const coverPath = path.join(MUSICS_DIR, coverFile);
      const coverStat = await fs.promises.stat(coverPath).catch(() => null);
      if (coverStat?.isFile() && Date.now() - coverStat.mtimeMs >= COVER_DELETE_MIN_AGE_MS) {
        await fs.promises.unlink(coverPath).catch(() => undefined);
      }
    }

    return NextResponse.json({ deleted: true });
  }).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Silinemedi: ${msg.slice(0, 200)}` }, { status: 500 });
  });
}
