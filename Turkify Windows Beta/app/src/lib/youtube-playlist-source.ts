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
  };
  const tracks = Array.isArray(body.tracks) ? body.tracks : [];
  return {
    name: typeof body.name === "string" && body.name ? body.name : "YouTube playlist",
    cover: typeof body.cover === "string" ? body.cover : "",
    tracks: tracks.filter((t): t is FetchedPlaylistTrack => isFetchedYoutubeTrack(t)),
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
export function fetchYoutubePlaylist(playlistId: string): Promise<FetchedPlaylist> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(resolveScriptsDir(), "youtube-playlist.py");
    const child = spawn(pythonBin(), [scriptPath, playlistId], { windowsHide: true, detached: process.platform !== "win32" });
    const unregister = registerChild(child, "playlist");
    // A chunk boundary can split a multi-byte character; the decoder holds the
    // partial bytes back so Turkish characters never become U+FFFD.
    const decoder = new StringDecoder("utf8");
    let stdout = "";
    let timedOut = false;
    let tooLarge = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        killChildTree(child);
      } catch {
        // ignore
      }
    }, FETCH_TIMEOUT_MS);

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
      unregister();
      clearTimeout(timer);
      reject(new Error("Liste okunamadı: python veya yt-dlp çalıştırılamadı."));
    });
    child.on("close", (code) => {
      unregister();
      clearTimeout(timer);
      stdout += decoder.end();
      if (timedOut) {
        reject(new Error("Liste okunamadı: işlem zaman aşımına uğradı."));
        return;
      }
      if (tooLarge) {
        reject(new Error("Liste okunamadı: çıktı çok büyük."));
        return;
      }
      if (code !== 0 && !stdout.trim()) {
        reject(new Error("Liste okunamadı: python veya yt-dlp çalıştırılamadı."));
        return;
      }
      try {
        resolve(parseYoutubePlaylistOutput(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Liste okunamadı."));
      }
    });
  });
}
