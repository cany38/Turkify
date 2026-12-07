import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { checkDownloadDir, readDownloadDir } from "../../../../lib/download-dir";
import { hostOnlyRejection } from "../../../../lib/lan-guard";
import { sanitizeMusicFileName, uniqueTargetName } from "../../../../lib/musics-dir";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** A remix WAV: ~11 MB per minute at 16-bit stereo 48 kHz. Even a half-hour
 *  track stays under this cap. */
const MAX_BYTES = 600 * 1024 * 1024;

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

/**
 * Writes the remix output into the user's chosen folder.
 *
 * Never into the `Musics` folder: this file belongs to the user's own disk,
 * not the app archive. Content streams to disk, so a hundred-megabyte WAV
 * never sits in memory.
 */
export async function POST(request: NextRequest) {
  // Writes into this computer's download folder: host-only, like the other
  // writers. A paired phone may not call it.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;

  const rawName = request.nextUrl.searchParams.get("name")?.trim() ?? "";
  if (!rawName) {
    return NextResponse.json({ error: "Dosya adı gerekli." }, { status: 400 });
  }
  if (path.extname(rawName).toLowerCase() !== ".wav") {
    return NextResponse.json({ error: "Yalnızca .wav yazılabilir." }, { status: 400 });
  }

  const stem = sanitizeMusicFileName(rawName.slice(0, rawName.length - 4));
  const desired = `${stem}.wav`;

  const { dir } = await readDownloadDir();
  const problem = await checkDownloadDir(dir);
  if (problem) {
    return NextResponse.json({ error: `${problem} (${dir})` }, { status: 400 });
  }

  const body = request.body;
  if (!body) {
    return NextResponse.json({ error: "Dosya içeriği okunamadı." }, { status: 400 });
  }

  let name = desired;
  let target = path.join(dir, name);
  let written = 0;
  let tooLarge = false;
  let created = false;

  try {
    // The file handle opens before the body streams: a transient OS lock
    // (antivirus scan, indexer, another open handle) fails the open, not
    // mid-write, so a short wait and retry usually succeeds. The request
    // body can only be consumed once, hence the open retries first.
    const opened = await openExclusiveWithRetry(dir, desired);
    name = opened.name;
    target = path.join(dir, name);
    created = true;
    const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
    source.on("data", (chunk: Buffer) => {
      written += chunk.byteLength;
      if (written > MAX_BYTES) {
        tooLarge = true;
        source.destroy(new Error("Dosya çok büyük."));
      }
    });
    await pipeline(source, opened.stream);
  } catch (err) {
    // Only remove a file this request actually created; the pre-existing
    // desired path may belong to the user.
    if (created) {
      await fs.promises.rm(target, { force: true }).catch(() => undefined);
    }
    if (tooLarge) {
      return NextResponse.json({ error: "Dosya çok büyük." }, { status: 413 });
    }
    return NextResponse.json({ error: describeWriteError(err, target) }, { status: 500 });
  }

  if (written < 1024) {
    await fs.promises.rm(target, { force: true }).catch(() => undefined);
    return NextResponse.json({ error: "Dosya çok küçük." }, { status: 400 });
  }

  return NextResponse.json({ saved: true, name, dir, bytes: written });
}
