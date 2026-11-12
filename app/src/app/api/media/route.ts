import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { MUSICS_DIR } from "../../../lib/musics-dir";
import { TRACK_META_FILE, readTrackMeta } from "../../../lib/track-meta";

export const dynamic = "force-dynamic";

const CONTENT_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".webm": "audio/webm",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  // Video podcasts: the player reads the audio track, a future player the video.
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  // Downloaded tracks' cover images sit in this folder too, same endpoint serves them.
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/**
 * Serves files from the `Musics` folder.
 *
 * The folder sits at the project root outside `public/`, so Next never
 * serves it on its own. Range support included: seeking in long tracks
 * works because of it.
 */

// Recorded video names, refreshed only when the info file itself changed:
// a long video streams its bytes in many range requests, and re-reading
// the JSON for each one would be wasted work.
let recordedVideoNames: { mtimeMs: number; names: Set<string> } | null = null;

/** True when the info file carries a video height for this name. */
async function isRecordedVideoName(fileName: string): Promise<boolean> {
  try {
    const metaPath = path.join(MUSICS_DIR, TRACK_META_FILE);
    const stat = await fs.promises.stat(metaPath);
    if (!recordedVideoNames || recordedVideoNames.mtimeMs !== stat.mtimeMs) {
      const meta = await readTrackMeta(MUSICS_DIR);
      const names = new Set<string>();
      for (const [name, entry] of Object.entries(meta)) {
        if (entry.videoHeight) names.add(name);
      }
      recordedVideoNames = { mtimeMs: stat.mtimeMs, names };
    }
    return recordedVideoNames.names.has(fileName);
  } catch {
    // No readable record: treat it as the audio-only download it looks like.
    return false;
  }
}
export async function GET(request: NextRequest) {
  const requested = request.nextUrl.searchParams.get("f")?.trim() ?? "";
  if (!requested) {
    return NextResponse.json({ error: "Dosya adı gerekli." }, { status: 400 });
  }

  // Plain file name only: no folder traversal, no absolute paths.
  const fileName = path.basename(requested);
  if (fileName !== requested || fileName.startsWith(".")) {
    return NextResponse.json({ error: "Geçersiz dosya adı." }, { status: 400 });
  }

  const ext = path.extname(fileName).toLowerCase();
  let contentType = CONTENT_TYPES[ext];
  if (!contentType) {
    return NextResponse.json({ error: "Desteklenmeyen dosya türü." }, { status: 400 });
  }
  // A `.webm` is either an audio-only download or a video podcast; only its
  // record says which. The dock's `<video>` refuses an `audio/webm` address,
  // so a recorded video is served as `video/webm`. The audio element plays
  // both types either way, the same way it already plays `video/mp4`.
  if (ext === ".webm" && (await isRecordedVideoName(fileName))) {
    contentType = "video/webm";
  }

  const filePath = path.join(MUSICS_DIR, fileName);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error("not a file");
  } catch {
    return NextResponse.json({ error: "Dosya bulunamadı." }, { status: 404 });
  }

  const size = stat.size;
  const range = request.headers.get("range");

  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Accept-Ranges", "bytes");
  headers.set(
    "Cache-Control",
    contentType.startsWith("image/")
      ? "public, max-age=31536000, immutable"
      : "no-store",
  );

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const startRaw = match[1];
      const endRaw = match[2];
      let start = startRaw ? parseInt(startRaw, 10) : 0;
      let end = endRaw ? parseInt(endRaw, 10) : size - 1;
      if (!startRaw && endRaw) {
        // "bytes=-500" means the last 500 bytes.
        start = Math.max(0, size - parseInt(endRaw, 10));
        end = size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
        headers.set("Content-Range", `bytes */${size}`);
        return new NextResponse(null, { status: 416, headers });
      }
      end = Math.min(end, size - 1);
      headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      headers.set("Content-Length", String(end - start + 1));
      const stream = Readable.toWeb(
        fs.createReadStream(filePath, { start, end }),
      ) as unknown as ReadableStream<Uint8Array>;
      return new NextResponse(stream, { status: 206, headers });
    }
  }

  headers.set("Content-Length", String(size));
  const stream = Readable.toWeb(
    fs.createReadStream(filePath),
  ) as unknown as ReadableStream<Uint8Array>;
  return new NextResponse(stream, { status: 200, headers });
}
