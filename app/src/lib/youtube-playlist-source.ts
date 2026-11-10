import { spawn } from "child_process";
import path from "path";
import { resolveScriptsDir } from "./data-dir";
import { pythonBin } from "./python-bin";
import { registerChild, killChildTree } from "./child-processes";
import type { ImportedPlaylistTrack } from "./types";
import type { FetchedPlaylist, FetchedPlaylistTrack } from "./spotify-playlist-source";

// Kept generous for a 1000-track list; yt-dlp pages in one call.
const FETCH_TIMEOUT_MS = 90_000;

/** Pulls the YouTube playlist id from a full URL or a bare id. */
export function extractYoutubePlaylistId(value: string): string | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  const match = text.match(/[?&]list=([A-Za-z0-9_-]+)/);
  if (match?.[1]) return match[1];
  if (/^(?:PL|RD|OL|UU|LL|FL)[A-Za-z0-9_-]{8,}$/.test(text)) return text;
  return null;
}

/** Turns script stdout into a `FetchedPlaylist`; throws a readable error when broken. */
export function parseYoutubePlaylistOutput(stdout: string): FetchedPlaylist {
  let parsed: unknown;
  try {
    // The script writes one JSON line; the trailing blank line is stripped.
    parsed = JSON.parse(stdout.trim().split("\n").filter(Boolean).pop() ?? "");
  } catch {
    throw new Error("Liste okunamadÄ±: python veya yt-dlp Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Liste okunamadÄ±: python veya yt-dlp Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±.");
  }
  const record = parsed as { ok?: unknown; error?: unknown };
  if (record.ok !== true) {
    const detail =
      typeof record.error === "string" && record.error.trim()
        ? record.error.trim().slice(0, 200)
        : "YouTube playlist okunamadÄ±.";
    throw new Error(`Liste okunamadÄ±: ${detail}`);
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
      artist: track.artist || "Bilinmeyen sanatÃ§Ä±",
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
    const child = spawn(pythonBin(), [scriptPath, playlistId], { windowsHide: true });
    const unregister = registerChild(child, "playlist");
    let stdout = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        killChildTree(child);
      } catch {
        // ignore
      }
    }, FETCH_TIMEOUT_MS);

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      // Oversized output must not bloat memory; finish early past the limit.
      if (stdout.length > 20_000_000) {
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
      reject(new Error("Liste okunamadÄ±: python veya yt-dlp Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±."));
    });
    child.on("close", (code) => {
      unregister();
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error("Liste okunamadÄ±: iÅŸlem zaman aÅŸÄ±mÄ±na uÄŸradÄ±."));
        return;
      }
      if (code !== 0 && !stdout.trim()) {
        reject(new Error("Liste okunamadÄ±: python veya yt-dlp Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±."));
        return;
      }
      try {
        resolve(parseYoutubePlaylistOutput(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Liste okunamadÄ±."));
      }
    });
  });
}
