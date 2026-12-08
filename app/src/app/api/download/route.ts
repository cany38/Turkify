import { NextRequest, NextResponse } from "next/server";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { MUSICS_DIR, moveClaimingName, sanitizeMusicFileName, truncateCodePoints, writeFileClaimingName } from "../../../lib/musics-dir";
import { readTrackMeta, removeTrackMetaEntry, saveTrackMetaEntry } from "../../../lib/track-meta";
import { decodeHtmlEntities } from "../../../lib/html-entities";
import {
  getYtDlpSelector,
  isRequestedAudioFormatUnavailable,
  matchesAudioFormat,
  parseAudioFormat,
} from "../../../lib/audio-format";
import { getVideoMergeContainer, getYtDlpVideoSelector } from "../../../lib/podcast";
import { buildContentDisposition } from "../../../lib/download-headers";
import {
  embedCoverInM4a,
  inspectAudioFile,
  resolveSpotifyMediaUrl,
  resolveYoutubeVideoId,
} from "../../../lib/external-audio";
import { downloadKills } from "../../../lib/download-jobs";
import { killChildTree, registerChild } from "../../../lib/child-processes";
import { hostOnlyRejection } from "../../../lib/lan-guard";
import { acquireServerDownloadSlot, isYoutubeEnforcementSignal, serverDownloadQueue } from "../../../lib/server-download-queue";
import { noteYoutubeFailure } from "../../../lib/youtube-cooldown";
import { isSignInRequired, isAgeRestricted, alternateSearchArgs, firstVideoId, friendlyYoutubeError, pushCookies, pushFallbackClients } from "../../../lib/yt-dlp-auth";
import { parseInstagramUrl } from "../../../lib/instagram-link";

export const dynamic = "force-dynamic";
// The ceiling follows what the route fetches: a video podcast runs minutes,
// not the two minutes a song needs, and the platform must not cut it off
// before its own timeout can report the failure cleanly.
export const maxDuration = 600;
const progressGlobal = globalThis as typeof globalThis & { __downloadProgress?: Map<string, { percent: number; phase: "matching" | "downloading"; updatedAt: number }> };
const progress = progressGlobal.__downloadProgress ??= new Map();
export async function GET(request: NextRequest) {
  // The progress id is a uuid the holder of the download knows; anything a
  // paired phone could learn about what this machine is fetching stays home.
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  const id = request.nextUrl.searchParams.get("id") ?? "";
  return NextResponse.json(progress.get(id) ?? { percent: 0 }, { headers: { "Cache-Control": "no-store" } });
}

/** Percent values in yt-dlp progress lines; never faked. */
export function parseProgressPercent(chunk: string): number[] {
  const out: number[] = [];
  for (const match of chunk.matchAll(/(\d+(?:\.\d+)?)%/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) out.push(value);
  }
  return out;
}

export { extractMediaUrl } from "../../../lib/external-audio";

// In-process lock so two simultaneous downloads of one track never clobber
// each other / spawn duplicate files. Kept on globalThis because the module
// can reload under dev-server HMR.
const globalDownloadLocks = globalThis as typeof globalThis & {
  __turkifyActiveDownloads?: Set<string>;
};
const activeDownloads =
  globalDownloadLocks.__turkifyActiveDownloads ??
  (globalDownloadLocks.__turkifyActiveDownloads = new Set<string>());

function wellFormedHeader(value: string): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/**
 * Downloads are passthrough: source audio lands as m4a with no re-encode.
 *
 * YouTube's best audio is ~130 kbps AAC / ~129 kbps Opus; converting to MP3
 * would grow the file and add a second lossy squeeze, so no conversion
 * anymore, the file is stored as is.
 */

function sanitizeForFile(value: string): string {
  return sanitizeMusicFileName(value);
}

function runCommand(
  command: string,
  args: string[],
  opts: { timeoutMs: number; onProgress?: (percent: number) => void; signal?: AbortSignal },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted?: boolean }> {
  return new Promise((resolve) => {
    // Never start the process on a late cancel.
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true });
      return;
    }
    const child = spawn(command, args, { windowsHide: true, detached: process.platform !== "win32" });
    // Registered: the shutdown path kills everything still running, and a
    // helper left unregistered survives the server that started it.
    const unregister = registerChild(child, "download");
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        killChildTree(child);
      } catch {
        // ignore
      }
    }, opts.timeoutMs);
    let abortFallback: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      try {
        killChildTree(child);
      } catch {
        // ignore
      }
      // A killed process usually closes at once; this completes the request
      // anyway when the close event is late, so the slot frees on time.
      abortFallback = setTimeout(() => done({ code: null, stdout, stderr, timedOut, aborted: true }), 750);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (result: { code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted?: boolean }) => {
      if (settled) return;
      settled = true;
      unregister();
      clearTimeout(timer);
      if (abortFallback) clearTimeout(abortFallback);
      opts.signal?.removeEventListener("abort", onAbort);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
      resolve(result);
    };

    if (child.stdout) {
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString();
        for (const value of parseProgressPercent(d.toString())) opts.onProgress?.(value);
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString();
        for (const value of parseProgressPercent(d.toString())) opts.onProgress?.(value);
      });
    }
    child.on("error", (err) => {
      done({ code: 1, stdout, stderr: stderr + String(err), timedOut, ...(opts.signal?.aborted ? { aborted: true as const } : {}) });
    });
    child.on("close", (code) => {
      // A download that meets the bot check switches the badges off too.
      if (code !== null && code !== 0) noteYoutubeFailure(`${stdout}\n${stderr}`);
      done({ code, stdout, stderr, timedOut, ...(opts.signal?.aborted ? { aborted: true as const } : {}) });
    });
  });
}

// Supported audio extensions; .m4a preferred first.
const AUDIO_EXTS = [".m4a", ".mp3", ".opus", ".webm", ".ogg", ".oga", ".aac", ".flac"];
// Video podcasts: preferred first so a merged video file wins over a stray audio.
const VIDEO_EXTS = [".mp4", ".webm", ".mkv", ".mov", ".m4v"];

// Windows keeps a killed helper's handle for a moment, so a cancelled
// download's folder can answer EPERM/EBUSY on the first delete. Retrying
// with a short backoff clears what a single attempt leaves behind.
async function removeDirWithRetry(dir: string, retries = 5, delayMs = 150): Promise<void> {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      break;
    }
  }
}

async function findFirstMedia(dir: string, videoOnly = false): Promise<string | null> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const order = videoOnly ? [...VIDEO_EXTS] : [...AUDIO_EXTS, ...VIDEO_EXTS];
    for (const ext of order) {
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith(ext)) continue;
        // yt-dlp leaves `.f137.mp4`-style stream fragments behind when a merge
        // fails; they are not the finished media.
        if (/\.f\d+\.[a-z0-9]+$/i.test(e.name)) continue;
        return path.join(dir, e.name);
      }
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        const nested = await findFirstMedia(path.join(dir, e.name), videoOnly);
        if (nested) return nested;
      }
    }
    return null;
  } catch {
    return null;
  }
}

// Response Content-Type value by extension.
function contentTypeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".m4a":
      return "audio/mp4";
    case ".mp3":
      return "audio/mpeg";
    case ".opus":
    case ".ogg":
    case ".oga":
      return "audio/ogg";
    case ".webm":
      return "audio/webm";
    case ".aac":
      return "audio/aac";
    case ".flac":
      return "audio/flac";
    case ".mp4":
      return "video/mp4";
    case ".m4v":
      return "video/x-m4v";
    case ".mkv":
      return "video/x-matroska";
    case ".mov":
      return "video/quicktime";
    default:
      return "application/octet-stream";
  }
}

// Addresses a cover image may download from: CDNs the search endpoints gave.
// The server never requests a random address, so the list stays closed; on a
// mismatch the cover is skipped and the download continues as is (backup cover shows).
const COVER_HOSTS = ["i.scdn.co", "scdn.co", "i.ytimg.com", "ytimg.com", "ggpht.com", "googleusercontent.com"];

function isAllowedCoverHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return COVER_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));
}

function coverExtFor(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("webp")) return ".webp";
  return ".jpg";
}

/** Redirect hops a cover fetch may follow before giving up. */
const COVER_MAX_REDIRECTS = 3;

/**
 * Downloads a remote cover image into memory. The same bytes embed into the
 * M4A and store as a separate file for the fast list view.
 *
 * Redirects are followed by hand (`redirect: "manual"`): every hop must pass
 * the same https and host-allowlist check, so an allowlisted CDN cannot bounce
 * the request onto an internal address. Trouble at any step returns undefined;
 * the download is unaffected.
 */
async function fetchCoverAsset(
  coverUrl: string,
  signal?: AbortSignal,
): Promise<{ data: Buffer; extension: string } | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  // The download's own cancellation must stop a slow cover fetch too.
  const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  try {
    let next: URL;
    try {
      next = new URL(coverUrl);
    } catch {
      return undefined;
    }
    for (let hop = 0; hop <= COVER_MAX_REDIRECTS; hop++) {
      if (next.protocol !== "https:") return undefined;
      if (!isAllowedCoverHost(next.hostname)) return undefined;
      const res = await fetch(next.toString(), { signal: combined, redirect: "manual" });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return undefined;
        try {
          next = new URL(location, next);
        } catch {
          return undefined;
        }
        continue;
      }
      if (!res.ok) return undefined;
      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("image/")) return undefined;
      const maxBytes = 5 * 1024 * 1024;
      // Reject an oversized cover from its header before buffering it; when
      // the header lies, the stream is cut at the limit so a large body never
      // lands in memory whole.
      const declared = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) return undefined;
      const reader = res.body?.getReader();
      if (!reader) return undefined;
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return undefined;
        }
        chunks.push(value);
      }
      if (total < 512) return undefined;
      return {
        data: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total),
        extension: coverExtFor(contentType),
      };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request: NextRequest) {
  const rejected = hostOnlyRejection(request);
  if (rejected) return rejected;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Gecersiz istek govdesi." }, { status: 400 });
  }

  const record = (body ?? {}) as Record<string, unknown>;
  const progressId = typeof record.progressId === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(record.progressId) ? record.progressId : "";
  for (const [id, entry] of progress) if (Date.now() - entry.updatedAt > 300_000) progress.delete(id);
  const onProgress = (percent: number) => {
    if (progressId) progress.set(progressId, { percent: Math.max(progress.get(progressId)?.percent ?? 0, Math.min(99, Math.floor(percent))), phase: "downloading", updatedAt: Date.now() });
  };
  const onPhase = (phase: "matching" | "downloading") => {
    if (progressId) progress.set(progressId, { percent: progress.get(progressId)?.percent ?? 0, phase, updatedAt: Date.now() });
  };
  // Closing the client connection (tab closed / cancel) kills yt-dlp, half
  // work is cleaned, no track lands in Musics. The queue died client side,
  // so no new download starts server side.
  const jobController = new AbortController();
  const onRequestAbort = () => {
    if (progressId) progress.delete(progressId);
    jobController.abort();
  };
  // The progress row, the queue kill handle and the abort listener are one
  // unit; every exit path that registered them drops them again, or an early
  // refusal leaves a "0 %" row and a listener behind.
  const clearProgressState = () => {
    request.signal.removeEventListener("abort", onRequestAbort);
    if (progressId) {
      progress.delete(progressId);
      downloadKills.delete(progressId);
    }
  };
  const parsedFormat = parseAudioFormat(record.format);
  if (!parsedFormat.ok) {
    return NextResponse.json({ error: "Geçersiz ses formatı." }, { status: 400 });
  }
  const audioFormat = parsedFormat.value;
  const source = typeof record.source === "string" ? record.source : "";
  // Podcast rows pick a quality: "audio" downloads the plain music road, a
  // number downloads a video capped at that height, audio stream copied as is.
  const videoMode = record.mode === "video";
  const rawQuality = typeof record.quality === "string" ? record.quality.trim() : "";
  const videoHeight = videoMode ? Number.parseInt(rawQuality, 10) : 0;
  if (videoMode && ![144, 360, 480, 720, 1080].includes(videoHeight)) {
    return NextResponse.json({ error: "Geçersiz video kalitesi." }, { status: 400 });
  }
  const isPodcast = record.podcast === true;
  const videoId = typeof record.videoId === "string" ? record.videoId.trim() : "";
  const instagramUrl = typeof record.instagramUrl === "string" ? record.instagramUrl.trim() : "";
  const spotifyId = typeof record.spotifyId === "string" ? record.spotifyId.trim() : "";
  const spotifyUrl = typeof record.spotifyUrl === "string" ? record.spotifyUrl.trim() : "";
  const query = typeof record.query === "string" ? record.query.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const artist = typeof record.artist === "string" ? record.artist.trim() : "";
  const album = typeof record.album === "string" ? record.album.trim() : "";
  const cover = typeof record.cover === "string" ? record.cover.trim() : "";
  // Spotify's duration; for picking the right version among YouTube candidates.
  const expectedDuration = (() => {
    const raw = record.duration;
    const value = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? ""));
    return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  })();
  const requestedPriority = record.priority === "codec" ? "codec" : "normal";

  let url: string | null = null;
  let useYtDlp = false;
  // Permanent id of the search record; written to the info file, the row
  // button greys out from here. Query downloads carry no id, stays empty.
  let externalId: string | undefined;

  if (source === "instagram" && instagramUrl) {
    const parsed = parseInstagramUrl(instagramUrl);
    if (!parsed) {
      return NextResponse.json({ error: "Geçersiz Instagram bağlantısı." }, { status: 400 });
    }
    url = parsed.canonicalUrl;
    useYtDlp = true;
    externalId = `instagram-${parsed.shortcode}`;
  } else if (source === "youtube" && videoId) {
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
      return NextResponse.json({ error: "Gecersiz YouTube video kimligi." }, { status: 400 });
    }
    url = `https://www.youtube.com/watch?v=${videoId}`;
    useYtDlp = true;
    externalId = `youtube-${videoId}`;
  } else if (source === "spotify" && (spotifyId || spotifyUrl)) {
    if (spotifyUrl && spotifyUrl.startsWith("https://open.spotify.com/")) {
      url = spotifyUrl;
      const trackMatch = /\/track\/([A-Za-z0-9]{10,30})/.exec(spotifyUrl);
      if (trackMatch?.[1]) externalId = `spotify-${trackMatch[1]}`;
    } else if (spotifyId) {
      const clean = spotifyId.replace(/^spotify-/, "");
      if (!/^[A-Za-z0-9]{10,30}$/.test(clean)) {
        return NextResponse.json({ error: "Gecersiz Spotify kimligi." }, { status: 400 });
      }
      url = `https://open.spotify.com/track/${clean}`;
      externalId = `spotify-${clean}`;
    }
  } else if (query) {
    if (query.length < 2 || query.length > 200) {
      return NextResponse.json({ error: "Sorgu cok kisa veya cok uzun." }, { status: 400 });
    }
    // Plain text is not a URL: yt-dlp resolves it through a search.
    url = `ytsearch1:${query.replace(/:/g, " ").trim()}`;
    useYtDlp = true;
  } else if (title) {
    if (title.length > 200) {
      return NextResponse.json({ error: "Parca adi cok uzun." }, { status: 400 });
    }
    const q = [title, artist].filter(Boolean).join(" ").trim();
    if (q.length < 2) {
      return NextResponse.json({ error: "Indirilecek parca bilgisi eksik." }, { status: 400 });
    }
    url = `ytsearch1:${q.replace(/:/g, " ").trim()}`;
    useYtDlp = true;
  }

  if (!url) {
    return NextResponse.json({ error: "Indirilecek kaynak belirtilmedi." }, { status: 400 });
  }

  // A fast double request for one track (double click / double request)
  // rejects the second before it starts downloading. Without the lock both
  // requests pass the dupe check below at once, both download and spawn a
  // "(2)" copy.
  const downloadLockKey =
    externalId ?? (url ? `url:${source}:${url.trim().toLowerCase()}` : null);
  if (downloadLockKey) {
    if (activeDownloads.has(downloadLockKey)) {
      return NextResponse.json(
        { error: "Bu parça şu anda indiriliyor, bitmesini bekle." },
        { status: 409 },
      );
    }
    activeDownloads.add(downloadLockKey);
  }
  const releaseDownloadLock = () => {
    if (downloadLockKey) activeDownloads.delete(downloadLockKey);
  };

  // A registered id in the folder means no second download: even when the
  // button sticks on an old bundle, the server creates no duplicate file.
  if (externalId) {
    try {
      const meta = await readTrackMeta();
      const dupes = Object.entries(meta).filter(([, entry]) => entry.externalId === externalId);
      let liveDupe: string | null = null;
      let liveDupeEntry: (typeof dupes)[number][1] | null = null;
      for (const [dupeName, dupeEntry] of dupes) {
        try {
          const dupeStat = await fs.promises.stat(path.join(MUSICS_DIR, dupeName));
          if (dupeStat.isFile()) {
            liveDupe = dupeName;
            liveDupeEntry = dupeEntry;
            break;
          }
        } catch {
          // No audio file, dead record; clean it up below and keep downloading.
        }
      }
      if (liveDupe) {
        releaseDownloadLock();
        return NextResponse.json(
          {
            error: `Bu parça zaten kütüphanede (${liveDupe}).`,
            code: "ALREADY_IN_LIBRARY",
            name: liveDupe,
            fileName: liveDupe,
            libraryId:
              typeof liveDupeEntry?.libraryId === "string" ? liveDupeEntry.libraryId : null,
          },
          { status: 409 },
        );
      }
      for (const [dupeName] of dupes) await removeTrackMetaEntry(dupeName);
    } catch {
      // Unreadable info means keep downloading, never keep the user waiting.
    }
  }

  // Registered only now: every refusal above (400/409) returns before a row
  // exists, and this still sits before the wait in line, so a cancel reaches
  // a download queued behind another one, not only the one running.
  onProgress(0);
  if (progressId) downloadKills.set(progressId, () => jobController.abort());
  request.signal.addEventListener("abort", onRequestAbort, { once: true });
  // The client may already be gone (the dupe check above); a listener added
  // to an aborted signal never fires, so the abort is applied by hand.
  if (request.signal.aborted) onRequestAbort();
  let releaseServerSlot: (() => void) | undefined;
  try {
    releaseServerSlot = await acquireServerDownloadSlot(requestedPriority, jobController.signal);
  } catch {
    releaseDownloadLock();
    clearProgressState();
    return NextResponse.json({ error: "İndirme iptal edildi." }, { status: 499 });
  }

  const workId = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const workDir = path.join(os.tmpdir(), `turkify-${workId}`);
  const decodedTitle = title ? decodeHtmlEntities(title) : title;
  const decodedArtist = artist ? decodeHtmlEntities(artist) : artist;
  const decodedAlbum = album ? decodeHtmlEntities(album) : album;
  const displayBase = sanitizeForFile([decodedTitle || query || spotifyId || videoId, decodedArtist].filter(Boolean).join(" - ") || "parca");

  try {
    await fs.promises.mkdir(workDir, { recursive: true });
  } catch {
    releaseServerSlot?.();
    releaseDownloadLock();
    clearProgressState();
    return NextResponse.json({ error: "Gecici klasor olusturulamadi." }, { status: 500 });
  }

  let result: { code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted?: boolean } | null = null;
  const abortError = () => NextResponse.json({ error: "İndirme iptal edildi." }, { status: 499 });

  try {
    // spotDL prints no download percent; the Spotify match first resolves to
    // an audio address via `spotdl url`, bytes come down with yt-dlp so the bar fills for real.
    let downloadUrl: string | null = url;
    if (!useYtDlp && url) {
      onPhase("matching");
      downloadUrl = await Promise.race([
        resolveSpotifyMediaUrl(
          url,
          decodedTitle || title,
          decodedArtist || artist,
          expectedDuration,
          jobController.signal,
        ),
        // On cancel before the match lands, spotdl dies on its own timeout;
        // this side drops immediately, nothing below moves to yt-dlp.
        new Promise<null>((resolve) => {
          if (jobController.signal.aborted) resolve(null);
          else jobController.signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
      ]);
      if (jobController.signal.aborted) {
        console.info(`[download] cancelled (matching): ${displayBase}`);
        return abortError();
      }
      if (!downloadUrl) {
        return NextResponse.json({ error: "Eşleşen ses bulunamadı." }, { status: 502 });
      }
      onPhase("downloading");
    }
    if (!downloadUrl) {
      return NextResponse.json({ error: "Indirilecek kaynak belirtilmedi." }, { status: 400 });
    }
    // Video podcasts: the preferred container follows the audio codec so the
    // audio stream is copied, never re-encoded (webm for opus, mp4 for aac).
    // The alternate container is the retry road when the video ships only one.
    const videoOptions = videoMode
      ? {
          primary: {
            selector: getYtDlpVideoSelector(videoHeight, audioFormat),
            merge: getVideoMergeContainer(audioFormat),
          },
          alternate: {
            selector: getYtDlpVideoSelector(videoHeight, audioFormat === "opus" ? "aac" : "opus"),
            merge: getVideoMergeContainer(audioFormat === "opus" ? "aac" : "opus"),
          },
        }
      : null;

    const runYtDlp = async (
      downloadUrl: string,
      fallback = false,
      override?: { selector: string; merge: "webm" | "mp4" },
    ): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; aborted?: boolean }> => {
      const outTemplate = path.join(workDir, `${displayBase.replace(/%/g, "%%")}.%(ext)s`);
      const denoPath = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "deno");
      const ffPath = path.join(process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl"), "ffmpeg");
      const ffDir = process.env.TURKIFY_TOOLS_DIR || path.join(os.homedir(), ".spotdl");
      const ytArgs: string[] = [
        "-m",
        "yt_dlp",
        "--newline",
        "--progress",
        "-f",
        override?.selector ?? getYtDlpSelector(audioFormat),
        "--embed-metadata",
        "-o",
        outTemplate,
      ];
      if (override) ytArgs.push("--merge-output-format", override.merge);
      pushCookies(ytArgs);
      if (fallback) {
        pushFallbackClients(ytArgs);
        // Deno only on the fallback: a JS runtime makes the default client
        // hand back addresses that answer 403 (measured 2026-11-08), and the
        // embedded player cannot solve YouTube's challenge without one.
        try {
          if (fs.existsSync(denoPath)) {
            ytArgs.push("--js-runtimes", `deno:${denoPath}`);
          }
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(ffPath)) {
          ytArgs.push("--ffmpeg-location", ffDir);
        }
      } catch {
        // ignore
      }
      // `--` ends the options: a query the user typed can never reach yt-dlp
      // as an argument of its own (argument injection).
      ytArgs.push("--", downloadUrl);
      return await runCommand(process.env.TURKIFY_PYTHON || "python3", ytArgs, {
        // A video is tens of times larger than a song; 1080p does not fit in
        // the 120 s an audio download gets. A cancel still lands instantly.
        timeoutMs: videoMode ? 300_000 : 120_000,
        onProgress,
        signal: jobController.signal,
      });
    };

    result = await runYtDlp(downloadUrl, false, videoOptions?.primary);

    // YouTube's sign-in wall, the same one playback meets: the embedded
    // player answers it, and a download is far too expensive to give up on
    // the first try. Only paid for when the wall is actually there.
    if (
      result.code !== 0 &&
      !result.aborted &&
      isSignInRequired(`${result.stdout}\n${result.stderr}`)
    ) {
      console.info(`[download] retrying through the embedded player: ${displayBase}`);
      result = await runYtDlp(downloadUrl, true, videoOptions?.primary);
    }

    // The age gate is answered by nothing but a session, so the next road is
    // the next upload of the same song: list the uploads, skip the ones
    // yt-dlp cannot open, and download the first that works.
    if (
      result.code !== 0 &&
      !result.aborted &&
      !useYtDlp &&
      isAgeRestricted(`${result.stdout}\n${result.stderr}`)
    ) {
      const search = [title, artist].filter(Boolean).join(" ").trim() || query;
      const alternateArgs = alternateSearchArgs(search);
      if (alternateArgs) {
        const probe = await runCommand(
          process.env.TURKIFY_PYTHON || "python3",
          ["-m", "yt_dlp", "-f", getYtDlpSelector(audioFormat), ...alternateArgs],
          { timeoutMs: 60_000, signal: jobController.signal },
        );
        const alternateId = firstVideoId(probe.stdout);
        if (alternateId) {
          console.info(`[download] trying the next upload: ${displayBase}`);
          // A video download keeps its selector here too, or the alternate
          // upload lands audio-only and the video search finds no file.
          result = await runYtDlp(`https://www.youtube.com/watch?v=${alternateId}`, false, videoOptions?.primary);
        }
      }
    }

    if (
      result.code !== 0 &&
      !result.aborted &&
      !videoMode &&
      isRequestedAudioFormatUnavailable(
        audioFormat,
        `${result.stdout}\n${result.stderr}`,
      )
    ) {
      return NextResponse.json(
        {
          code: "OPUS_UNAVAILABLE",
          error: "Bu parçada Opus ses akışı yok.",
        },
        { status: 422 },
      );
    }

    // Video: the preferred container may not exist for this video (no webm
    // video, or no opus audio). Retry the other container before giving up.
    if (
      videoMode &&
      videoOptions &&
      result.code !== 0 &&
      !result.aborted &&
      !result.timedOut
    ) {
      const hasMedia = await findFirstMedia(workDir, true);
      if (!hasMedia) {
        console.info(`[download] retrying video as ${videoOptions.alternate.merge}: ${displayBase}`);
        result = await runYtDlp(downloadUrl, false, videoOptions.alternate);
      }
    }

    if (result.code !== 0 && !result.aborted && isYoutubeEnforcementSignal(`${result.stdout}\n${result.stderr}`)) {
      serverDownloadQueue.pauseFor(60_000);
      return NextResponse.json(
        { code: "YOUTUBE_RATE_LIMITED", error: "YouTube geçici olarak doğrulama istiyor; yeni indirme denenmedi." },
        { status: 429 },
      );
    }

    // The match (spotdl) may point at a wrong or unusable video (like an age
    // gate). When the download blows up before starting, a title+artist
    // alternate is found and tried once more; only when no file came down.
    if (result.code !== 0 && !result.timedOut && !result.aborted) {
      const hasAudio = await findFirstMedia(workDir, videoMode);
      // Only a Spotify match falls back: a YouTube row names one exact
      // video, and quietly saving a different upload under its id was a
      // substitute the user never chose.
      if (!hasAudio && !useYtDlp && (decodedTitle || title)) {
        const fallbackId = await resolveYoutubeVideoId(
          decodedTitle || title,
          decodedArtist || artist,
          expectedDuration,
        );
        if (fallbackId && jobController.signal.aborted === false) {
          const fallbackUrl = `https://www.youtube.com/watch?v=${fallbackId}`;
          if (fallbackUrl !== downloadUrl) {
            console.info(`[download] retrying (${fallbackId}): ${displayBase}`);
            // Same road for video: the retry must ask for the video flavour,
            // never quietly drop to an audio-only download.
            result = await runYtDlp(fallbackUrl, false, videoOptions?.primary);
          }
        }
      }
    }

    if (!result) {
      return NextResponse.json({ error: "Indirme baslatilamadi." }, { status: 500 });
    }
    if (result.code !== 0 && !result.aborted && isYoutubeEnforcementSignal(`${result.stdout}\n${result.stderr}`)) {
      serverDownloadQueue.pauseFor(60_000);
      return NextResponse.json(
        { code: "YOUTUBE_RATE_LIMITED", error: "YouTube geçici olarak doğrulama istiyor; yeni indirme denenmedi." },
        { status: 429 },
      );
    }
    if (result.aborted || jobController.signal.aborted) {
      console.info(`[download] cancelled: ${displayBase}`);
      return abortError();
    }
    if (result.timedOut) {
      return NextResponse.json({ error: "Indirme zaman asimina ugradi. Baglantiyi kontrol et ve tekrar dene." }, { status: 504 });
    }
    if (result.code !== 0) {
      const fullOutput = `${result.stdout}\n${result.stderr}`.trim();
      if (!videoMode && isRequestedAudioFormatUnavailable(audioFormat, fullOutput)) {
        return NextResponse.json(
          {
            code: "OPUS_UNAVAILABLE",
            error: "Bu parçada Opus ses akışı yok.",
          },
          { status: 422 },
        );
      }
      // A post-processing step (metadata embed, cover mux) can fail after the
      // audio itself landed; a playable file beats a 502 and a discarded file.
      const salvaged = await findFirstMedia(workDir, videoMode);
      if (!salvaged) {
        // A wall gets the app's own sentence. Anything else keeps the log tail,
        // because an unknown failure is only diagnosable from its own text.
        const wall = friendlyYoutubeError(fullOutput);
        if (wall) return NextResponse.json({ error: wall }, { status: 502 });
        const combined = fullOutput.slice(-1200);
        const hint = combined.toLowerCase().includes("ffmpeg") ? " FFmpeg bulunamadi." : "";
        // The real cause sits at the log tail (ERROR line); the head is usually
        // harmless progress output, hence the tail shows.
        return NextResponse.json({ error: `Indirme basarisiz oldu.${hint} ${combined.slice(-600)}`.trim() }, { status: 502 });
      }
    }

    let audioPath = await findFirstMedia(workDir, videoMode);
    if (!audioPath) {
      const combined = `${result.stdout}\n${result.stderr}`.trim().slice(0, 800);
      return NextResponse.json({ error: `Dosya bulunamadi. ${combined}`.trim() }, { status: 502 });
    }
    const coverAsset = cover ? await fetchCoverAsset(cover, jobController.signal) : undefined;
    if (jobController.signal.aborted) return abortError();
    if (!videoMode && audioFormat === "aac" && coverAsset) {
      const temporaryCover = path.join(workDir, `cover${coverAsset.extension}`);
      try {
        await fs.promises.writeFile(temporaryCover, coverAsset.data);
        audioPath = await embedCoverInM4a(audioPath, temporaryCover);
      } catch {
        // The cover is best effort: a failed mux must not throw the audio away.
        // The cover still lands as a separate file next to the track.
      }
    }
    if (jobController.signal.aborted) return abortError();

    // Audio downloads must carry the chosen codec. A video download is not
    // checked against it: the container follows the audio codec, but the
    // merge may legitimately land on the other lossless stream.
    if (!videoMode) {
      try {
        const inspected = await inspectAudioFile(audioPath);
        if (!matchesAudioFormat(audioFormat, inspected.codec, inspected.ext)) {
          return NextResponse.json(
            { error: "İndirilen dosya seçilen ses formatıyla eşleşmedi." },
            { status: 502 },
          );
        }
      } catch {
        return NextResponse.json(
          { error: "İndirilen ses dosyası doğrulanamadı." },
          { status: 502 },
        );
      }
    }

    // Size is judged before the move: a rejected file must never reach the
    // Musics folder, or it shows up in the library as a recordless track.
    if (jobController.signal.aborted) return abortError();
    const downloadedSize = (await fs.promises.stat(audioPath)).size;
    if (downloadedSize < 1024) {
      return NextResponse.json({ error: "Indirilen dosya cok kucuk, bozuk olabilir." }, { status: 502 });
    }
    // Video podcasts run far larger than a song; the cap only stops runaway files.
    const sizeLimit = videoMode ? 4096 * 1024 * 1024 : 300 * 1024 * 1024;
    if (downloadedSize > sizeLimit) {
      return NextResponse.json({ error: "Dosya cok buyuk." }, { status: 413 });
    }

    // Every downloaded track lands permanently in the Musics folder at the project root.
    if (jobController.signal.aborted) return abortError();
    let storedPath = audioPath;
    let storedName = path.basename(audioPath);
    let savedToMusics = false;
    try {
      await fs.promises.mkdir(MUSICS_DIR, { recursive: true });
      // The extension comes from the real file found, never hardcoded.
      const foundExt = path.extname(audioPath) || ".m4a";
      storedName = await moveClaimingName(audioPath, MUSICS_DIR, `${displayBase}${foundExt}`);
      storedPath = path.join(MUSICS_DIR, storedName);
      savedToMusics = true;
      // The cancel may land while rename() runs; do not let the library keep
      // a file the user cancelled.
      if (jobController.signal.aborted) {
        await fs.promises.rm(storedPath, { force: true }).catch(() => undefined);
        return abortError();
      }
    } catch (err) {
      console.error("Could not write into the Musics folder", err);
      return NextResponse.json(
        { error: "İndirilen dosya müzik klasörüne kaydedilemedi. Tekrar dene." },
        { status: 500 },
      );
    }

    // Track info goes into the folder's info file: later list reads take
    // title/artist/album/source and cover from here. When the folder write
    // fails (temp file), no record is kept, nothing dangles.
    const libraryId = savedToMusics ? randomUUID() : undefined;
    if (savedToMusics) {
      const origin = source === "spotify" || source === "youtube" || source === "instagram" ? source : undefined;
      let coverFile: string | undefined;
      if (coverAsset) {
        try {
          const audioExt = path.extname(storedName);
          const stem = storedName.slice(0, storedName.length - audioExt.length);
          coverFile = await writeFileClaimingName(MUSICS_DIR, `${stem}${coverAsset.extension}`, coverAsset.data);
        } catch {
          coverFile = undefined;
        }
      }
      if (jobController.signal.aborted) {
        if (coverFile) {
          await fs.promises.rm(path.join(MUSICS_DIR, coverFile), { force: true }).catch(() => undefined);
        }
        await fs.promises.rm(storedPath, { force: true }).catch(() => undefined);
        return abortError();
      }
      const metaSaved = await saveTrackMetaEntry(storedName, {
        title: truncateCodePoints(decodedTitle || displayBase, 80),
        artist: truncateCodePoints(decodedArtist, 80),
        album: truncateCodePoints(decodedAlbum, 80),
        ...(origin ? { origin } : {}),
        ...(coverFile ? { coverFile } : {}),
        ...(externalId ? { externalId } : {}),
        ...(libraryId ? { libraryId } : {}),
        ...(isPodcast ? { podcast: true as const } : {}),
        ...(videoMode ? { videoHeight } : {}),
        updatedAt: Date.now(),
      });
      if (!metaSaved) {
        if (coverFile) {
          await fs.promises.rm(path.join(MUSICS_DIR, coverFile), { force: true }).catch(() => undefined);
        }
        await fs.promises.rm(storedPath, { force: true }).catch(() => undefined);
        return NextResponse.json(
          { error: "Parca bilgisi kaydedilemedi. Tekrar dene." },
          { status: 500 },
        );
      }
      if (jobController.signal.aborted) {
        await removeTrackMetaEntry(storedName);
        if (coverFile) {
          await fs.promises.rm(path.join(MUSICS_DIR, coverFile), { force: true }).catch(() => undefined);
        }
        await fs.promises.rm(storedPath, { force: true }).catch(() => undefined);
        return abortError();
      }
    }

    const headers = new Headers();    headers.set("Content-Type", contentTypeForExt(path.extname(storedName)));
    // The real file size, so the client never has to read a huge video body
    // just to learn it; the audio road keeps Content-Length too.
    headers.set("X-File-Size", String(downloadedSize));
    // File names may hold UTF-8 (’, s, g); the plain carrier blows up on
    // non-Latin-1 characters, hence the RFC 5987 double carrier.
    headers.set("Content-Disposition", buildContentDisposition(storedName));
    headers.set("X-Saved-File", encodeURIComponent(storedName));
    if (libraryId) headers.set("X-Library-Id", libraryId);
    if (title) headers.set("X-Track-Title", encodeURIComponent(wellFormedHeader(title)));
    if (artist) headers.set("X-Track-Artist", encodeURIComponent(wellFormedHeader(artist)));
    if (album) headers.set("X-Track-Album", encodeURIComponent(wellFormedHeader(album)));
    if (cover) headers.set("X-Track-Cover", encodeURIComponent(wellFormedHeader(cover)));

    // A video is already on disk; the client only reads the headers, so never
    // pull a multi-gigabyte file into memory to have it discarded.
    if (videoMode) {
      return NextResponse.json({ ok: true }, { status: 200, headers });
    }

    const data = await fs.promises.readFile(storedPath);
    headers.set("Content-Length", String(data.byteLength));
    return new NextResponse(data, { status: 200, headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Bilinmeyen hata: ${msg.slice(0, 500)}` }, { status: 500 });
  } finally {
    releaseServerSlot?.();
    releaseDownloadLock();
    clearProgressState();
    await removeDirWithRetry(workDir).catch(() => {
      // ignore
    });
  }
}
