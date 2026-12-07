import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { checkDownloadDir, readDownloadDir } from "../../../../lib/download-dir";
import { hostOnlyRejection } from "../../../../lib/lan-guard";
import { sanitizeMusicFileName, uniqueTargetName, claimExclusiveFile, moveClaimingName } from "../../../../lib/musics-dir";
import { runCommand } from "../../../../lib/external-audio";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** A remix WAV: ~11 MB per minute at 16-bit stereo 48 kHz. Even a half-hour
 *  track stays under this cap. */
class BodyTooLargeError extends Error {}

const MAX_BYTES = 600 * 1024 * 1024;

/** One request body may not exceed this: the platform cuts a single body at
 *  ~10 MiB, so large remixes arrive in 4 MiB chunks well below that cut. */
const CHUNK_BODY_MAX_BYTES = 8 * 1024 * 1024;

/** Client-generated upload handle; `crypto.randomUUID()` fits. */
const UPLOAD_ID_RE = /^[A-Za-z0-9-]{8,80}$/;

/** Incomplete multipart uploads older than this are swept with their file. */
const UPLOAD_TTL_MS = 30 * 60 * 1000;
/** Hidden, restart-discoverable prefix for partial assemblies. */
const MULTIPART_PREFIX = ".turkify-remix-";
const MULTIPART_SUFFIX = ".part";
const MAX_MULTIPART_UPLOADS = 16;
const MAX_MULTIPART_STAGING_BYTES = 2 * MAX_BYTES;

interface MultipartUpload {
  /** Working file on disk (always the WAV assembly). */
  name: string;
  dir: string;
  /** Sanitized stem the client asked for; later chunks must echo it. */
  stem: string;
  total: number;
  count: number;
  nextIndex: number;
  format: RemixContainer;
  updatedAt: number;
}

const uploadGlobal = globalThis as typeof globalThis & {
  __turkifyRemixUploads?: Map<string, MultipartUpload>;
  __turkifyRemixUploadLock?: Promise<void>;
};
const multipartUploads =
  uploadGlobal.__turkifyRemixUploads ??= new Map<string, MultipartUpload>();

/** Serializes order checks with the append so duplicate indexes cannot race. */
async function withRemixUploadLock<T>(run: () => Promise<T>): Promise<T> {
  const previous = uploadGlobal.__turkifyRemixUploadLock ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  uploadGlobal.__turkifyRemixUploadLock = tail;
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (uploadGlobal.__turkifyRemixUploadLock === tail) {
      uploadGlobal.__turkifyRemixUploadLock = undefined;
    }
  }
}

/**
 * Drops stale multipart state and orphaned `.part` files. The scan is by
 * filename, not the in-memory map, so a restart cannot strand half a remix.
 * Returns the bytes still held by partial assemblies.
 */
async function sweepMultipartUploads(dir: string, now: number): Promise<number> {
  for (const [id, entry] of multipartUploads) {
    if (now - entry.updatedAt <= UPLOAD_TTL_MS) continue;
    multipartUploads.delete(id);
    void fs.promises.rm(path.join(entry.dir, entry.name), { force: true }).catch(() => undefined);
  }
  const activeNames = new Set([...multipartUploads.values()].map((entry) => entry.name));
  const entries = await fs.promises.readdir(dir).catch(() => [] as string[]);
  let bytes = 0;
  for (const name of entries) {
    if (!name.startsWith(MULTIPART_PREFIX) || !name.endsWith(MULTIPART_SUFFIX)) continue;
    const full = path.join(dir, name);
    const stat = await fs.promises.stat(full).catch(() => null);
    if (!stat?.isFile()) continue;
    if (!activeNames.has(name) && now - stat.mtimeMs > UPLOAD_TTL_MS) {
      await fs.promises.rm(full, { force: true }).catch(() => undefined);
      continue;
    }
    bytes += stat.size;
  }
  return bytes;
}

/** Download container the client asked for. */
type RemixContainer = "wav" | "mp3" | "aac";

/** Bitrate for compressed remixes: compact next to the WAV. */
const CONVERT_BITRATE = "192k";

/** Conversion budget: a half-hour WAV still converts well inside this. */
const CONVERT_TIMEOUT_MS = 180_000;

function parseContainer(params: URLSearchParams, ext: string): RemixContainer | null {
  const raw = params.get("format")?.trim().toLowerCase() ?? "";
  const extFormat: RemixContainer = ext === ".mp3" ? "mp3" : ext === ".m4a" ? "aac" : "wav";
  if (raw === "") return extFormat;
  if (raw !== "wav" && raw !== "mp3" && raw !== "aac") return null;
  if (raw !== extFormat) return null;
  return raw;
}

/** ffmpeg binary: the bundled one first, PATH as fallback. */
function ffmpegCommand(): string {
  try {
    // The launcher's tool folder, as the download and codec paths use; the
    // Windows ".exe" name never exists here.
    const bundled = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "ffmpeg");
    if (fs.existsSync(bundled)) return bundled;
  } catch {
    // Fall through to PATH.
  }
  return "ffmpeg";
}

/**
 * Converts an assembled WAV to a compressed container in place.
 *
 * Returns the converted file name. The WAV is removed on success; on
 * failure nothing usable stays behind (the caller deletes the WAV too).
 */
async function convertWav(
  dir: string,
  wavName: string,
  stem: string,
  format: RemixContainer,
): Promise<string> {
  const ext = format === "aac" ? ".m4a" : ".mp3";
  const codec = format === "aac" ? "aac" : "libmp3lame";
  const wavTarget = path.join(dir, wavName);
  // Reserve the final name before ffmpeg starts. Two exports of the same
  // stem must not both write the same path with `-y`.
  const claimed = await claimExclusiveFile(dir, `${stem}${ext}`);
  const outName = claimed.name;
  const outTarget = path.join(dir, outName);
  await new Promise<void>((resolve) => claimed.stream.end(() => resolve()));
  const temporary = path.join(
    dir,
    `${MULTIPART_PREFIX}${randomUUID()}.tmp${ext}`,
  );
  try {
    const result = await runCommand(
      ffmpegCommand(),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-n",
        "-i",
        wavTarget,
        "-codec:a",
        codec,
        "-b:a",
        CONVERT_BITRATE,
        temporary,
      ],
      CONVERT_TIMEOUT_MS,
    );
    if (result.timedOut || result.code !== 0) {
      throw new Error(
        result.timedOut
          ? `${format.toUpperCase()} dönüştürme zaman aşımına uğradı.`
          : `${format.toUpperCase()} dönüştürülemedi, FFmpeg kurulu olmayabilir.`,
      );
    }
    const stat = await fs.promises.stat(temporary).catch(() => null);
    if (!stat?.isFile() || stat.size < 1024) {
      throw new Error(`${format.toUpperCase()} dosyası oluşturulamadı.`);
    }
    await fs.promises.rename(temporary, outTarget);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    await fs.promises.rm(outTarget, { force: true }).catch(() => undefined);
    throw error;
  }
  await fs.promises.rm(wavTarget, { force: true }).catch(() => undefined);
  return outName;
}

/** Transient lock codes worth waiting out instead of failing at once. */
const RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EMFILE", "ENFILE"]);
const OPEN_ATTEMPTS = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Opens the stream exclusively; resolves on open, rejects on error. */
function openExclusive(target: string): Promise<fs.WriteStream> {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(target, { flags: "wx" });
    stream.once("open", () => resolve(stream));
    stream.once("error", (err) => {
      stream.destroy();
      reject(err);
    });
  });
}

/**
 * Opens a fresh exclusive handle, retrying transient OS locks with backoff.
 * On a name race (EEXIST) a new unique name is picked; the used name rides
 * along so the response and the cleanup remove the right file.
 */
async function openExclusiveWithRetry(
  dir: string,
  desired: string,
): Promise<{ stream: fs.WriteStream; name: string }> {
  let candidate = await uniqueTargetName(dir, desired);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt++) {
    try {
      const stream = await openExclusive(path.join(dir, candidate));
      return { stream, name: candidate };
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "EEXIST") {
        candidate = await uniqueTargetName(dir, `${Date.now()}-${desired}`);
        continue;
      }
      if (!code || !RETRYABLE_CODES.has(code) || attempt === OPEN_ATTEMPTS - 1) throw err;
      await sleep(150 * (attempt + 1));
    }
  }
  throw lastError;
}

/** Opens an existing file for appending; resolves on open, rejects on error. */
function openAppend(target: string): Promise<fs.WriteStream> {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(target, { flags: "a" });
    stream.once("open", () => resolve(stream));
    stream.once("error", (err) => {
      stream.destroy();
      reject(err);
    });
  });
}

/**
 * Streams one request body into an open file handle.
 *
 * Returns the bytes this body carried. Rejects past `cap` so an oversized
 * part fails the open write instead of filling the disk.
 */
async function streamBodyToFile(
  body: ReadableStream<Uint8Array>,
  stream: fs.WriteStream,
  cap: number,
): Promise<number> {
  let written = 0;
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  source.on("data", (chunk: Buffer) => {
    written += chunk.byteLength;
    if (written > cap) source.destroy(new BodyTooLargeError("Parça çok büyük."));
  });
  await pipeline(source, stream);
  return written;
}

/** Turns a raw fs error into something the user can act on. */
function describeWriteError(err: unknown, target: string): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const detail = err instanceof Error ? err.message : String(err);
  if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
    return `Yazılamadı: dosya başka bir programda açık olabilir ya da antivirüs tarıyordur. Kapatıp tekrar dene. (${code} ${target})`.slice(0, 280);
  }
  if (code === "ENOSPC") return `Yazılamadı: disk dolu. (${target})`;
  return `Yazılamadı: ${detail.slice(0, 200)}`;
}

function parseNonNegativeInt(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  if (!/^\d{1,10}$/.test(value.trim())) return null;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Writes the remix output into the user's chosen folder.
 *
 * Never into the `Musics` folder: this file belongs to the user's own disk,
 * not the app archive. Content streams to disk, so a hundred-megabyte WAV
 * never sits in memory.
 *
 * Two shapes: a plain single body (small files), or sequential chunks of one
 * `uploadId` (`index`/`count`/`total` query). A single body is cut at ~10 MiB
 * by the platform, which used to turn every full-length remix into a ~50
 * second stub; chunks stay at 4 MiB and the server appends them, so the
 * saved file is the whole song.
 */
export async function POST(request: NextRequest) {
  // Writes into this computer's download folder: host-only, like the other
  // writers (transfer-export, download-dir). A paired phone may not call it.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  const params = request.nextUrl.searchParams;
  const rawName = params.get("name")?.trim() ?? "";
  if (!rawName) {
    return NextResponse.json({ error: "Dosya adı gerekli." }, { status: 400 });
  }
  const ext = path.extname(rawName).toLowerCase();
  if (ext !== ".wav" && ext !== ".mp3" && ext !== ".m4a") {
    return NextResponse.json({ error: "Yalnızca .wav/.mp3/.m4a yazılabilir." }, { status: 400 });
  }
  const format = parseContainer(params, ext);
  if (!format) {
    return NextResponse.json({ error: "Biçim uyuşmuyor (format/name)." }, { status: 400 });
  }

  const stem = sanitizeMusicFileName(rawName.slice(0, rawName.length - 4));
  // Assembly is always WAV (what the browser renders); MP3 converts at the
  // end, so the client never uploads twice for two containers.
  const desiredWav = `${stem}.wav`;

  const { dir } = await readDownloadDir();
  const problem = await checkDownloadDir(dir);
  if (problem) {
    return NextResponse.json({ error: `${problem} (${dir})` }, { status: 400 });
  }

  const body = request.body;
  if (!body) {
    return NextResponse.json({ error: "Dosya içeriği okunamadı." }, { status: 400 });
  }

  const uploadId = params.get("uploadId")?.trim() ?? "";
  if (!uploadId) {
    return saveSingleBody(dir, desiredWav, stem, format, body);
  }
  return saveChunk(dir, desiredWav, stem, format, uploadId, params, body);
}

/** Plain single-body upload (small files); unchanged legacy path. */
async function saveSingleBody(
  dir: string,
  desiredWav: string,
  stem: string,
  format: RemixContainer,
  body: ReadableStream<Uint8Array>,
): Promise<NextResponse> {
  let name = desiredWav;
  let target = path.join(dir, name);
  let written = 0;
  let created = false;

  try {
    // The file handle opens before the body streams: a transient OS lock
    // (antivirus scan, indexer, another open handle) fails the open, not
    // mid-write, so a short wait and retry usually succeeds. The request
    // body can only be consumed once, hence the open retries first.
    const opened = await openExclusiveWithRetry(dir, desiredWav);
    name = opened.name;
    target = path.join(dir, name);
    created = true;
    written = await streamBodyToFile(body, opened.stream, MAX_BYTES);
  } catch (err) {
    // Only remove a file this request actually created; the pre-existing
    // desired path may belong to the user.
    if (created) {
      await fs.promises.rm(target, { force: true }).catch(() => undefined);
    }
    if (err instanceof BodyTooLargeError) {
      return NextResponse.json({ error: err.message }, { status: 413 });
    }
    return NextResponse.json({ error: describeWriteError(err, target) }, { status: 500 });
  }

  if (written < 1024) {
    await fs.promises.rm(target, { force: true }).catch(() => undefined);
    return NextResponse.json({ error: "Dosya çok küçük." }, { status: 400 });
  }

  if (format === "wav") {
    return NextResponse.json({ saved: true, name, dir, bytes: written });
  }
  try {
    const outName = await convertWav(dir, name, stem, format);
    const bytes = (await fs.promises.stat(path.join(dir, outName))).size;
    return NextResponse.json({ saved: true, name: outName, dir, bytes });
  } catch (err) {
    await fs.promises.rm(target, { force: true }).catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message.slice(0, 280) }, { status: 500 });
  }
}

/** One chunk (`index` of `count`) of a multipart upload. */
async function saveChunk(
  dir: string,
  desiredWav: string,
  stem: string,
  format: RemixContainer,
  uploadId: string,
  params: URLSearchParams,
  body: ReadableStream<Uint8Array>,
): Promise<NextResponse> {
  return withRemixUploadLock(() =>
    saveChunkLocked(dir, desiredWav, stem, format, uploadId, params, body),
  );
}

async function saveChunkLocked(
  dir: string,
  desiredWav: string,
  stem: string,
  format: RemixContainer,
  uploadId: string,
  params: URLSearchParams,
  body: ReadableStream<Uint8Array>,
): Promise<NextResponse> {
  if (!UPLOAD_ID_RE.test(uploadId)) {
    return NextResponse.json({ error: "Geçersiz yükleme kimliği." }, { status: 400 });
  }
  const index = parseNonNegativeInt(params.get("index"));
  const count = parseNonNegativeInt(params.get("count"));
  const total = parseNonNegativeInt(params.get("total"));
  if (index === null || count === null || total === null) {
    return NextResponse.json({ error: "Parça bilgisi eksik (index/count/total)." }, { status: 400 });
  }
  if (count < 1 || count > 4096 || index >= count) {
    return NextResponse.json({ error: "Parça numarası geçersiz." }, { status: 400 });
  }
  if (total < 1024 || total > MAX_BYTES) {
    return NextResponse.json({ error: "Dosya boyutu geçersiz." }, { status: 400 });
  }

  const fail = async (
    target: string | null,
    message: string,
    status: number,
  ): Promise<NextResponse> => {
    // A failed upload leaves nothing behind: the client starts over with a
    // fresh id, never by resuming a half file. A null target means the open
    // failed before this request created anything, so a pre-existing file
    // with the desired name must not be removed.
    multipartUploads.delete(uploadId);
    if (target) {
      await fs.promises.rm(target, { force: true }).catch(() => undefined);
    }
    return NextResponse.json({ error: message }, { status });
  };

  // First chunk claims the file name exclusively; later chunks must echo the
  // same stem/container and ride the registered upload, so no request can
  // append to a file it did not start.
  if (index === 0) {
    // A repeated first chunk starts over, but the previous partial file must
    // go with it; otherwise every retry leaks another assembly.
    const previous = multipartUploads.get(uploadId);
    if (previous) {
      multipartUploads.delete(uploadId);
      await fs.promises.rm(path.join(previous.dir, previous.name), { force: true }).catch(() => undefined);
    }
    const stagedBytes = await sweepMultipartUploads(dir, Date.now());
    if (multipartUploads.size >= MAX_MULTIPART_UPLOADS) {
      return NextResponse.json({ error: "Aynı anda çok fazla dönüştürme var." }, { status: 429 });
    }
    // Reserve the declared final size of every active assembly, not just the
    // bytes that happened to arrive so far. Otherwise sixteen small first
    // chunks can all grow past the staging budget later.
    let reservedBytes = 0;
    for (const entry of multipartUploads.values()) reservedBytes += entry.total;
    if (Math.max(stagedBytes, reservedBytes) + total > MAX_MULTIPART_STAGING_BYTES) {
      return NextResponse.json({ error: "Dönüştürme alanı doldu." }, { status: 413 });
    }

    const tempName = `${MULTIPART_PREFIX}${uploadId}-${randomUUID()}${MULTIPART_SUFFIX}`;
    let name = tempName;
    let target = path.join(dir, tempName);
    let created = false;
    try {
      const opened = await openExclusiveWithRetry(dir, tempName);
      name = opened.name;
      target = path.join(dir, name);
      created = true;
      const chunkBytes = await streamBodyToFile(body, opened.stream, CHUNK_BODY_MAX_BYTES);
      if (chunkBytes === 0) {
        return fail(target, "Parça boş geldi.", 400);
      }
      if (count === 1) {
        return finishMultipart(uploadId, dir, name, stem, format, target, total, fail);
      }
      multipartUploads.set(uploadId, {
        name,
        dir,
        stem,
        total,
        count,
        nextIndex: 1,
        format,
        updatedAt: Date.now(),
      });
      return NextResponse.json({ saved: false, name, dir, bytes: chunkBytes, index });
    } catch (err) {
      if (err instanceof BodyTooLargeError) return fail(created ? target : null, err.message, 413);
      return fail(created ? target : null, describeWriteError(err, target), 500);
    }
  }

  const entry = multipartUploads.get(uploadId);
  // The client echoes the working name after the first chunk; the stem and
  // container must still match the registered upload.
  if (!entry || entry.dir !== dir || entry.stem !== stem || entry.count !== count || entry.total !== total || entry.format !== format || entry.nextIndex !== index) {
    return NextResponse.json({ error: "Yükleme sırası uyuşmuyor, baştan başla." }, { status: 409 });
  }
  const target = path.join(dir, entry.name);
  try {
    const stat = await fs.promises.stat(target).catch(() => null);
    if (!stat?.isFile()) {
      return fail(target, "Yükleme bulunamadı, baştan başla.", 404);
    }
    const stream = await openAppend(target);
    const chunkBytes = await streamBodyToFile(body, stream, CHUNK_BODY_MAX_BYTES);
    if (chunkBytes === 0) {
      return fail(target, "Parça boş geldi.", 400);
    }
    const size = (await fs.promises.stat(target)).size;
    if (size > total) {
      return fail(target, "Dosya bildirilen boyutu aştı, baştan başla.", 400);
    }
    entry.updatedAt = Date.now();
    entry.nextIndex = index + 1;
    if (index < count - 1) {
      if (size > MAX_BYTES) {
        return fail(target, "Dosya çok büyük.", 413);
      }
      return NextResponse.json({ saved: false, name: entry.name, dir, bytes: size, index });
    }
    return finishMultipart(uploadId, dir, entry.name, stem, format, target, total, fail);
  } catch (err) {
    return fail(target, describeWriteError(err, target), 500);
  }
}

/**
 * Final chunk: the bytes on disk must equal the declared total. MP3 converts
 * here, so the WAV never outlives the request it was assembled in.
 */
async function finishMultipart(
  uploadId: string,
  dir: string,
  wavName: string,
  stem: string,
  format: RemixContainer,
  target: string,
  total: number,
  fail: (target: string | null, message: string, status: number) => Promise<NextResponse>,
): Promise<NextResponse> {
  multipartUploads.delete(uploadId);
  const size = await fs.promises.stat(target).then((s) => s.size).catch(() => -1);
  if (size !== total) {
    return fail(target, `Dosya eksik yazıldı (${size}/${total} bayt), tekrar dene.`, 500);
  }
  if (size < 1024) {
    return fail(target, "Dosya çok küçük.", 400);
  }
  if (format === "wav") {
    const finalName = await moveClaimingName(target, dir, `${stem}.wav`);
    return NextResponse.json({ saved: true, name: finalName, dir, bytes: size });
  }
  try {
    const outName = await convertWav(dir, wavName, stem, format);
    const bytes = (await fs.promises.stat(path.join(dir, outName))).size;
    return NextResponse.json({ saved: true, name: outName, dir, bytes });
  } catch (err) {
    await fs.promises.rm(target, { force: true }).catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message.slice(0, 280) }, { status: 500 });
  }
}

/**
 * Aborts a multipart upload: removes its partial file so no stub lingers.
 * Idempotent; unknown ids still answer ok.
 */
export async function DELETE(request: NextRequest) {
  const deleteRejected = hostOnlyRejection(request);
  if (deleteRejected) return deleteRejected;
  const uploadId = request.nextUrl.searchParams.get("uploadId")?.trim() ?? "";
  if (!UPLOAD_ID_RE.test(uploadId)) {
    return NextResponse.json({ error: "Geçersiz yükleme kimliği." }, { status: 400 });
  }
  const { dir } = await readDownloadDir();
  await withRemixUploadLock(async () => {
    await sweepMultipartUploads(dir, Date.now());
    const entry = multipartUploads.get(uploadId);
    if (entry) {
      multipartUploads.delete(uploadId);
      await fs.promises.rm(path.join(entry.dir, entry.name), { force: true }).catch(() => undefined);
    }
  });
  return NextResponse.json({ aborted: true });
}
