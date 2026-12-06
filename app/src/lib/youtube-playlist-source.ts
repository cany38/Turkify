import { spawn } from "child_process";
import path from "path";
import { StringDecoder } from "string_decoder";
import { resolveScriptsDir } from "./data-dir";
import { pythonBin } from "./python-bin";
import { registerChild, killChildTree } from "./child-processes";
import type { ImportedPlaylistTrack } from "./types";
import type { FetchedPlaylist, FetchedPlaylistTrack } from "./spotify-playlist-source";

// Kept generous for a 1000-track list; yt-dlp pages in one call.
const FETCH_TIMEOUT_MS = 90_000;
/** Oversized output must not bloat memory; finish early past the limit. */
const MAX_OUTPUT_BYTES = 20_000_000;

export type YoutubePlaylistErrorClass = "temporary" | "missing" | "unknown";

// A missing list and a list that could not be reached right now look similar
// in yt-dlp's wording. Only a clear "not there" is a 404: a rate limit or a
// timeout is temporary and the user should retry, not be told the list is gone.
const TEMPORARY_ERROR =
  /geçici|gecici|timeout|zaman aşımı|zaman asimi|\b429\b|too many requests|\b503\b|rate limit|econnreset|etimedout/i;
const MISSING_ERROR =
  /bulunamad[ıi]|not found|\b404\b|gizli|private|unavailable|does not exist/i;

export function classifyYoutubePlaylistError(message: string): YoutubePlaylistErrorClass {
  if (TEMPORARY_ERROR.test(message)) return "temporary";
  if (MISSING_ERROR.test(message)) return "missing";
  return "unknown";
}

/** Pulls the YouTube playlist id from a full URL or a bare id. */
export function extractYoutubePlaylistId(value: string): string | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  const match = text.match(/[?&]list=([A-Za-z0-9_-]+)/);
  const candidate = match?.[1] ?? text;
  // The same shape the Python reader accepts: a bad id is a 400, not a 502.
  return /^(?:PL|RD|OL|UU|LL|FL)[A-Za-z0-9_-]{8,}$/.test(candidate) ? candidate : null;
}

/** Turns script stdout into a `FetchedPlaylist`; throws a readable error when broken. */
export function parseYoutubePlaylistOutput(stdout: string): FetchedPlaylist {
  let parsed: unknown;
  try {
    // The script writes one JSON line; the trailing blank line is stripped.
    parsed = JSON.parse(stdout.trim().split("\n").filter(Boolean).pop() ?? "");
  } catch {
    throw new Error("Liste okunamadı: python veya yt-dlp çalıştırılamadı.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Liste okunamadı: python veya yt-dlp çalıştırılamadı.");
  }
  const record = parsed as { ok?: unknown; error?: unknown };
  if (record.ok !== true) {
    const detail =
      typeof record.error === "string" && record.error.trim()
        ? record.error.trim().slice(0, 200)
        : "YouTube playlist okunamadı.";
    throw new Error(`Liste okunamadı: ${detail}`);
  }
  const body = record as {
    name?: unknown;
    cover?: unknown;
    tracks?: unknown;
    skipped?: unknown;
  };
  const tracks = Array.isArray(body.tracks) ? body.tracks : [];
  const skipped =
    typeof body.skipped === "number" && Number.isFinite(body.skipped) && body.skipped >= 0
      ? Math.floor(body.skipped)
      : undefined;
  return {
    name: typeof body.name === "string" && body.name ? body.name : "YouTube playlist",
    cover: typeof body.cover === "string" ? body.cover : "",
    tracks: tracks.filter((t): t is FetchedPlaylistTrack => isFetchedYoutubeTrack(t)),
    ...(skipped !== undefined ? { skipped } : {}),
  };
}

/** Checks whether a raw record has the expected shape. */
function isFetchedYoutubeTrack(value: unknown): value is FetchedPlaylistTrack {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.title === "string" &&
    typeof v.artist === "string" &&
    typeof v.album === "string" &&
    typeof v.duration === "number" &&
    typeof v.url === "string"
  );
}

/**
 * Converts script output into the track the UI uses; a pure function.
 * A missing cover falls to the playlist cover (or the default when that is
 * missing too).
 */
export function mapFetchedYoutubeTracks(
  tracks: FetchedPlaylistTrack[],
  playlistCover: string,
  podcast = false,
): ImportedPlaylistTrack[] {
  const fallbackCover = playlistCover || "/covers/demo-01.svg";
  const mapped: ImportedPlaylistTrack[] = [];
  for (const track of tracks) {
    if (!track.id || !track.title) continue;
    mapped.push({
      id: `youtube-${track.id}`,
      source: "youtube",
      youtubeId: track.id,
      youtubeUrl: track.url || `https://www.youtube.com/watch?v=${track.id}`,
      title: track.title,
      artist: track.artist || "Bilinmeyen sanatçı",
      album: track.album || "YouTube",
      duration: Math.round(track.duration),
      cover: track.cover || fallbackCover,
      // A podcast list keeps its videos out of the music lists.
      ...(podcast ? { podcast: true } : {}),
    });
  }
  return mapped;
}

/** Runs the script under `python` and parses the JSON output. */
export function fetchYoutubePlaylist(playlistId: string, signal?: AbortSignal): Promise<FetchedPlaylist> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Liste okunamadı: işlem iptal edildi."));
      return;
    }
    const scriptPath = path.join(resolveScriptsDir(), "youtube-playlist.py");
    const child = spawn(pythonBin(), [scriptPath, playlistId], { windowsHide: true, detached: process.platform !== "win32" });
    const unregister = registerChild(child, "playlist");
    // A chunk boundary can split a multi-byte character; the decoder holds the
    // partial bytes back so Turkish characters never become U+FFFD.
    const decoder = new StringDecoder("utf8");
    let stdout = "";
    let timedOut = false;
    let tooLarge = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;

    const cleanup = () => {
      unregister();
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      settle();
    };
    const onAbort = () => {
      try {
        killChildTree(child);
      } catch {
        // The child may already be gone; close still cleans the registry.
      }
      finish(() => reject(new Error("Liste okunamadı: işlem iptal edildi.")));
    };

    timer = setTimeout(() => {
      timedOut = true;
      try {
        killChildTree(child);
      } catch {
        // ignore
      }
    }, FETCH_TIMEOUT_MS);

    signal?.addEventListener("abort", onAbort, { once: true });

    // yt-dlp logs warnings to stderr; an unread pipe fills at 64 KB and
    // deadlocks the child until the timeout fires.
    child.stderr?.resume();
    child.stdout?.on("data", (d: Buffer) => {
      stdout += decoder.write(d);
      // Oversized output must not bloat memory; finish early past the limit.
      if (stdout.length > MAX_OUTPUT_BYTES) {
        tooLarge = true;
        try {
          killChildTree(child);
        } catch {
          // ignore
        }
      }
    });
    child.on("error", () => {
      finish(() => reject(new Error("Liste okunamadı: python veya yt-dlp çalıştırılamadı.")));
    });
    child.on("close", (code) => {
      stdout += decoder.end();
      if (timedOut) {
        finish(() => reject(new Error("Liste okunamadı: işlem zaman aşımına uğradı.")));
        return;
      }
      if (tooLarge) {
        finish(() => reject(new Error("Liste okunamadı: çıktı çok büyük.")));
        return;
      }
      if (code !== 0 && !stdout.trim()) {
        finish(() => reject(new Error("Liste okunamadı: python veya yt-dlp çalıştırılamadı.")));
        return;
      }
      finish(() => {
        try {
          resolve(parseYoutubePlaylistOutput(stdout));
        } catch (error) {
          reject(error instanceof Error ? error : new Error("Liste okunamadı."));
        }
      });
    });
  });
}
