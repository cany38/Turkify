import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { MUSICS_DIR } from "../../../../lib/musics-dir";
import { ALLOWED_MEDIA_EXTENSIONS } from "../../../../lib/media-formats";
import { readTrackMeta, removeTrackMetaEntry } from "../../../../lib/track-meta";
import { hostOnlyRejection } from "../../../../lib/lan-guard";

export const dynamic = "force-dynamic";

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

  // Read the record before the audio goes: a concurrent list read drops the
  // record the moment the file disappears, and the cover name would be lost
  // with it, leaving the image orphaned on disk.
  const meta = await readTrackMeta();
  const coverFile = meta[fileName]?.coverFile;
  // A transfer can hand two songs the same picture; it goes with the last one.
  const sharedCover = coverFile
    ? Object.entries(meta).some(
        ([name, entry]) =>
          name !== fileName && entry.coverFile?.toLowerCase() === coverFile.toLowerCase(),
      )
    : false;

  try {
    await fs.promises.unlink(target);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Silinemedi: ${msg.slice(0, 200)}` }, { status: 500 });
  }

  // The cover image and info record go with the audio file; no orphan files
  // or dead records pile up in the folder. Both delete best-effort.
  if (coverFile && !sharedCover) {
    await fs.promises.unlink(path.join(MUSICS_DIR, coverFile)).catch(() => undefined);
  }
  await removeTrackMetaEntry(fileName);

  return NextResponse.json({ deleted: true });
}
