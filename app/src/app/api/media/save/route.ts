import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { MUSICS_DIR, claimExclusiveFile, sanitizeMusicFileName } from "../../../../lib/musics-dir";
import { hostOnlyRejection } from "../../../../lib/lan-guard";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_BYTES = 100 * 1024 * 1024;
const ALLOWED_EXT = new Set([".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac"]);

/** Raised while the body streams past MAX_BYTES; the route answers 413. */
class BodyTooLargeError extends Error {}

/**
 * Streams the request body into an open file handle, counting bytes as they
 * land. Past MAX_BYTES the source is destroyed, so an oversized upload never
 * sits in memory whole or lands on disk complete.
 */
async function streamBodyToFile(
  body: ReadableStream<Uint8Array>,
  stream: fs.WriteStream,
): Promise<number> {
  let written = 0;
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  source.on("data", (chunk: Buffer) => {
    written += chunk.byteLength;
    if (written > MAX_BYTES) source.destroy(new BodyTooLargeError("Dosya çok büyük."));
  });
  await pipeline(source, stream);
  return written;
}

/**
 * Writes a track sitting in the browser into the `Musics` folder.
 *
 * Before the folder rule arrived, downloaded tracks lived only in IndexedDB;
 * this endpoint moves them to disk. The body streams straight to the file
 * while bytes are counted, so the 100 MB cap answers before the whole upload
 * is in memory. A same-name same-size file already there is never rewritten,
 * reports "skipped".
 */
export async function POST(request: NextRequest) {
  // Writing into the library belongs to the machine: a paired phone that
  // found the API must not be able to fill the disk with uploads.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  const rawName = request.nextUrl.searchParams.get("name")?.trim() ?? "";
  if (!rawName) {
    return NextResponse.json({ error: "Dosya adı gerekli." }, { status: 400 });
  }

  const ext = path.extname(rawName).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    return NextResponse.json({ error: "Desteklenmeyen dosya türü." }, { status: 400 });
  }

  const stem = sanitizeMusicFileName(rawName.slice(0, rawName.length - ext.length));
  const desired = `${stem}${ext}`;

  const body = request.body;
  if (!body) {
    return NextResponse.json({ error: "Dosya içeriği okunamadı." }, { status: 400 });
  }

  try {
    await fs.promises.mkdir(MUSICS_DIR, { recursive: true });

    // The name is claimed by the exclusive open itself: a parallel upload
    // holding the same name loses the claim and walks to the next suffix
    // instead of overwriting or failing.
    let name = desired;
    let target = path.join(MUSICS_DIR, desired);
    let written = 0;
    let stream: fs.WriteStream | null = null;
    try {
      const claimed = await claimExclusiveFile(MUSICS_DIR, desired);
      name = claimed.name;
      target = path.join(MUSICS_DIR, name);
      stream = claimed.stream;
      written = await streamBodyToFile(body, stream);
    } catch (err) {
      // Only this call's own half file goes; the other writer's file, claimed
      // under its own name, is left alone.
      if (stream) await fs.promises.rm(target, { force: true }).catch(() => undefined);
      if (err instanceof BodyTooLargeError) {
        return NextResponse.json({ error: "Dosya çok büyük." }, { status: 413 });
      }
      throw err;
    }

    if (written < 1024) {
      await fs.promises.rm(target, { force: true }).catch(() => undefined);
      return NextResponse.json({ error: "Dosya çok küçük." }, { status: 400 });
    }

    // Same name + same size means the track is already on disk; the fresh
    // copy goes, the existing file stays untouched. A `name` equal to the
    // wanted one is the file just written itself, never a skip.
    if (name !== desired) {
      const existing = await fs.promises.stat(path.join(MUSICS_DIR, desired)).catch(() => null);
      if (existing?.isFile() && existing.size === written) {
        await fs.promises.rm(target, { force: true }).catch(() => undefined);
        return NextResponse.json({ saved: false, skipped: true, name: desired });
      }
    }
    return NextResponse.json({ saved: true, skipped: false, name });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Klasöre yazılamadı: ${msg.slice(0, 200)}` }, { status: 500 });
  }
}
