import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { MUSICS_DIR, moveClaimingName, sanitizeMusicFileName } from "../../../../lib/musics-dir";
import { hostOnlyRejection } from "../../../../lib/lan-guard";
import {
  ALLOWED_MEDIA_EXTENSIONS,
  MAX_MEDIA_UPLOAD_BYTES,
  VIDEO_MEDIA_EXTENSIONS,
} from "../../../../lib/media-formats";
import { saveTrackMetaEntry } from "../../../../lib/track-meta";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_BYTES = MAX_MEDIA_UPLOAD_BYTES;
const ALLOWED_EXT = ALLOWED_MEDIA_EXTENSIONS;
const MAX_UPLOAD_CHUNKS = 2048;
// A page can invent upload ids in a loop; both the order map and the staging
// folder need a ceiling so it cannot fill memory or the disk. Mirrors the
// Android bridge's limits.
const MAX_ACTIVE_UPLOADS = 64;
const MAX_STAGING_BYTES = 2 * MAX_BYTES;

const chunkStateStore = globalThis as typeof globalThis & {
  __turkifyMediaChunkNext?: Map<string, { next: number; touchedAt: number }>;
};
const nextChunkByUpload =
  chunkStateStore.__turkifyMediaChunkNext ??
  (chunkStateStore.__turkifyMediaChunkNext = new Map<string, { next: number; touchedAt: number }>());

const uploadLockGlobal = globalThis as typeof globalThis & {
  __turkifyMediaUploadLock?: Promise<void>;
};

/**
 * One upload writer at a time. The order check, staging quota check and the
 * write itself must be one atomic step, otherwise two requests can both pass
 * the same `next` index or the same free-byte snapshot.
 */
async function withMediaUploadLock<T>(run: () => Promise<T>): Promise<T> {
  const previous = uploadLockGlobal.__turkifyMediaUploadLock ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  uploadLockGlobal.__turkifyMediaUploadLock = tail;
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (uploadLockGlobal.__turkifyMediaUploadLock === tail) {
      uploadLockGlobal.__turkifyMediaUploadLock = undefined;
    }
  }
}

/**
 * Derives title/artist/album from a file name when no info record exists.
 * Handles "Artist - Title", "Artist - Album - Title", "01 - Artist - Title",
 * percent-encoded names and underscores. The Windows build keeps this in
 * track-meta; the upload route needs the same fallback so a video upload's
 * record carries the real artist and title instead of a bare stem.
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

/** Raised while the body streams past MAX_BYTES; the route answers 413. */
class BodyTooLargeError extends Error {}

/** The body size the client declared, or null when it sent no Content-Length. */
function declaredBodyBytes(request: NextRequest): number | null {
  const raw = request.headers.get("content-length");
  if (!raw) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Streams the request body into an open file handle, counting bytes as they
 * land. Past MAX_BYTES the source is destroyed, so an oversized upload never
 * sits in memory whole or lands on disk complete.
 */
async function streamBodyToFile(
  body: ReadableStream<Uint8Array>,
  stream: fs.WriteStream,
  initialBytes: number = 0,
): Promise<number> {
  let written = 0;
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  source.on("data", (chunk: Buffer) => {
    written += chunk.byteLength;
    if (initialBytes + written > MAX_BYTES) source.destroy(new BodyTooLargeError("Dosya çok büyük."));
  });
  await pipeline(source, stream);
  return written;
}

/** Clears stale parts and answers the bytes still sitting in the folder. */
async function cleanupStaleChunks(stagingDir: string, keepUploadId?: string): Promise<number> {
  const entries = await fs.promises.readdir(stagingDir).catch(() => [] as string[]);
  const cutoff = Date.now() - 30 * 60 * 1000;
  const liveUploadIds = new Set<string>();
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(stagingDir, entry);
      const stat = await fs.promises.stat(fullPath).catch(() => null);
      if (!stat || !stat.isFile()) return 0;
      const uploadId = entry.endsWith(".part") ? entry.slice(0, -".part".length) : null;
      if (stat.mtimeMs < cutoff) {
        if (uploadId) nextChunkByUpload.delete(uploadId);
        await fs.promises.rm(fullPath, { force: true }).catch(() => undefined);
        return 0;
      }
      if (uploadId) liveUploadIds.add(uploadId);
      return stat.size;
    }),
  );
  // A sibling upload's part file may not exist yet while its first chunk is
  // still being written, so an id missing from the staging folder is only
  // dropped once it has gone untouched past the cutoff. Dropping it sooner
  // deleted a live upload's order and made its next chunk answer 409.
  for (const [id, entry] of nextChunkByUpload) {
    if (id !== keepUploadId && !liveUploadIds.has(id) && Date.now() - entry.touchedAt > cutoff) {
      nextChunkByUpload.delete(id);
    }
  }
  return sizes.reduce((total, size) => total + size, 0);
}

async function finalizeUploadedTarget(
  desired: string,
  ext: string,
  target: string,
  name: string,
  written: number,
  isVideoHint: boolean,
) {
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
  if (isVideoHint && !VIDEO_MEDIA_EXTENSIONS.has(ext)) {
    // The extension alone does not mark this as a video (`.webm` is either),
    // so the record carries the flag. The name still holds the artist and
    // title, so it is parsed rather than thrown away.
    const parsed = parseFilenameMetadataFallback(name);
    await saveTrackMetaEntry(name, {
      title: parsed.title || path.basename(name, ext),
      artist: parsed.artist ?? "",
      album: parsed.album ?? "",
      video: true,
      updatedAt: Date.now(),
    }).catch(() => undefined);
  }
  return NextResponse.json({ saved: true, skipped: false, name });
}

/**
 * Writes a track sitting in the browser into the `Musics` folder.
 *
 * Before the folder rule arrived, downloaded tracks lived only in IndexedDB;
 * this endpoint moves them to disk. The body streams straight to the file
 * while bytes are counted, so the 1 GB cap answers before the whole upload
 * is in memory. A same-name same-size file already there is never rewritten,
 * reports "skipped".
 */
export async function POST(request: NextRequest) {
  // Writing into the library belongs to the machine: a paired phone that
  // found the API must not be able to fill the disk with uploads.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;

  // Same-origin rule as delete: a cross-site page must not write into the
  // library through the user's browser.
  const host = request.headers.get("host") ?? "";
  const origin = request.headers.get("origin");
  if (origin && origin !== `http://${host}` && origin !== `https://${host}`) {
    return NextResponse.json({ error: "Yetkisiz CSRF isteği." }, { status: 403 });
  }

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

  // Refuse an oversized body before a byte is streamed. The writer enforces
  // the cap again as bytes land, but a declared size answers at once.
  const declaredBytes = declaredBodyBytes(request);
  if (declaredBytes !== null && declaredBytes > MAX_BYTES) {
    return NextResponse.json({ error: "Dosya çok büyük." }, { status: 413 });
  }

  const isVideoHint = request.nextUrl.searchParams.get("video") === "1";
  const uploadId = request.nextUrl.searchParams.get("uploadId")?.trim() ?? "";

  try {
    await fs.promises.mkdir(MUSICS_DIR, { recursive: true });

    if (uploadId) {
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(uploadId)) {
        return NextResponse.json({ error: "Geçersiz yükleme kimliği." }, { status: 400 });
      }
      const chunkIndex = Number(request.nextUrl.searchParams.get("chunkIndex"));
      const totalChunks = Number(request.nextUrl.searchParams.get("totalChunks"));
      if (
        !Number.isInteger(chunkIndex) ||
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        totalChunks > MAX_UPLOAD_CHUNKS ||
        chunkIndex < 0 ||
        chunkIndex >= totalChunks
      ) {
        return NextResponse.json({ error: "Geçersiz parça bilgisi." }, { status: 400 });
      }

      return await withMediaUploadLock(async () => {
        const stagingDir = path.join(MUSICS_DIR, ".upload-chunks");
      await fs.promises.mkdir(stagingDir, { recursive: true });
      const partPath = path.join(stagingDir, `${uploadId}.part`);
      // The order map is kept in step with the staging folder on every chunk,
      // so an upload abandoned after its part file was removed leaves no
      // entry behind.
      const liveBytes = await cleanupStaleChunks(stagingDir, uploadId);
      // A page can open upload ids in a loop; the order map gets a ceiling too.
      if (
        chunkIndex === 0 &&
        !nextChunkByUpload.has(uploadId) &&
        nextChunkByUpload.size >= MAX_ACTIVE_UPLOADS
      ) {
        return NextResponse.json({ error: "Aynı anda çok fazla yükleme var." }, { status: 429 });
      }
      // A fresh first chunk replaces whatever was staged before, so its old
      // bytes must not count against the folder cap.
      const replacedBytes =
        chunkIndex === 0 ? ((await fs.promises.stat(partPath).catch(() => null))?.size ?? 0) : 0;
      if (chunkIndex === 0) {
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        nextChunkByUpload.set(uploadId, { next: 0, touchedAt: Date.now() });
      }
      if (nextChunkByUpload.get(uploadId)?.next !== chunkIndex) {
        return NextResponse.json({ error: "Parça sırası uyuşmuyor." }, { status: 409 });
      }
      const existingPart = await fs.promises.stat(partPath).catch(() => null);
      const existingBytes = existingPart?.isFile() ? existingPart.size : 0;

      // The staging folder is shared scratch space; refuse a chunk that would
      // push it past the cap instead of letting uploads fill the disk.
      if (declaredBytes !== null && liveBytes - replacedBytes + declaredBytes > MAX_STAGING_BYTES) {
        nextChunkByUpload.delete(uploadId);
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        return NextResponse.json({ error: "Yükleme alanı doldu." }, { status: 413 });
      }

      const appendStream = fs.createWriteStream(partPath, {
        flags: chunkIndex === 0 ? "w" : "a",
      });
      let written = 0;
      try {
        written = await streamBodyToFile(body, appendStream, existingBytes);
      } catch (err) {
        nextChunkByUpload.delete(uploadId);
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        if (err instanceof BodyTooLargeError) {
          return NextResponse.json({ error: "Dosya çok büyük." }, { status: 413 });
        }
        throw err;
      }
      // A streaming client sends no Content-Length; enforce the cap on the
      // bytes that actually landed.
      if (declaredBytes === null && liveBytes - replacedBytes + written > MAX_STAGING_BYTES) {
        nextChunkByUpload.delete(uploadId);
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        return NextResponse.json({ error: "Yükleme alanı doldu." }, { status: 413 });
      }

      if (chunkIndex + 1 < totalChunks) {
        nextChunkByUpload.set(uploadId, { next: chunkIndex + 1, touchedAt: Date.now() });
        return NextResponse.json({ saved: false, skipped: false, partial: true, chunkIndex });
      }

      nextChunkByUpload.delete(uploadId);
      const finalStat = await fs.promises.stat(partPath).catch(() => null);
      const totalWritten = finalStat?.isFile() ? finalStat.size : 0;
      if (totalWritten < 1) {
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        return NextResponse.json({ error: "Dosya boş olamaz." }, { status: 400 });
      }

      // Same name and size already on disk: the staged copy is redundant, so
      // the check runs before the full copy, not after it.
      const existingTarget = await fs.promises.stat(path.join(MUSICS_DIR, desired)).catch(() => null);
      if (existingTarget?.isFile() && existingTarget.size === totalWritten) {
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
        return NextResponse.json({ saved: false, skipped: true, name: desired });
      }

      let name = desired;
      let target = path.join(MUSICS_DIR, desired);
      try {
        name = await moveClaimingName(partPath, MUSICS_DIR, desired);
        target = path.join(MUSICS_DIR, name);
      } catch (err) {
        throw err;
      } finally {
        await fs.promises.rm(partPath, { force: true }).catch(() => undefined);
      }

      return finalizeUploadedTarget(desired, ext, target, name, totalWritten, isVideoHint);
    });
    }

    // Write to an unguessable staging file first, then publish the completed
    // bytes with an atomic claim+rename. A crash mid-upload can never leave a
    // half-written media file in Musics.
    return await withMediaUploadLock(async () => {
      const stagingDir = path.join(MUSICS_DIR, ".upload-chunks");
      await fs.promises.mkdir(stagingDir, { recursive: true });
      const temporary = path.join(stagingDir, `${randomUUID()}.tmp`);
      let name = desired;
      let target = path.join(MUSICS_DIR, desired);
      let written = 0;
      try {
        const stream = fs.createWriteStream(temporary, { flags: "wx" });
        written = await streamBodyToFile(body, stream);
        if (written < 1) {
          await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
          return NextResponse.json({ error: "Dosya boş olamaz." }, { status: 400 });
        }
        name = await moveClaimingName(temporary, MUSICS_DIR, desired);
        target = path.join(MUSICS_DIR, name);
      } catch (err) {
        await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
        if (err instanceof BodyTooLargeError) {
          return NextResponse.json({ error: "Dosya çok büyük." }, { status: 413 });
        }
        throw err;
      }

      return finalizeUploadedTarget(desired, ext, target, name, written, isVideoHint);
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Klasöre yazılamadı: ${msg.slice(0, 200)}` }, { status: 500 });
  }
}
