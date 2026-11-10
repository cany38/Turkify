import { spawn } from "child_process";
import path from "path";
import { resolveScriptsDir } from "./data-dir";
import { pythonBin } from "./python-bin";
import type { ImportedPlaylistTrack } from "./types";

/** Raw track record the script writes to stdout; album/cover may be empty on old clients. */
export interface FetchedPlaylistTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  /** Duration (seconds, rounded). */
  duration: number;
  url: string;
  cover?: string;
}

/** Playlist resolved from the script; track covers may be empty. */
export interface FetchedPlaylist {
  name: string;
  cover: string;
  tracks: FetchedPlaylistTrack[];
}

// Kept generous for a 1000-track list; spotDL pages internally.
const FETCH_TIMEOUT_MS = 90_000;
/** Oversized output must not bloat memory; finish early past the limit. */
const MAX_OUTPUT_BYTES = 20_000_000;

/** Turns script stdout into a `FetchedPlaylist`; throws a readable error when broken. */
export function parsePlaylistScriptOutput(stdout: string): FetchedPlaylist {
  let parsed: unknown;
  try {
    // The script writes one JSON line; the trailing blank line is stripped.
    parsed = JSON.parse(stdout.trim().split("\n").filter(Boolean).pop() ?? "");
  } catch {
    throw new Error("Liste okunamadÄ±: python veya spotDL Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Liste okunamadÄ±: python veya spotDL Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±.");
  }
  const record = parsed as { ok?: unknown; error?: unknown };
  if (record.ok !== true) {
    const detail =
      typeof record.error === "string" && record.error.trim()
        ? record.error.trim().slice(0, 200)
        : "Spotify playlist okunamadÄ±.";
    throw new Error(`Liste okunamadÄ±: ${detail}`);
  }
  const body = record as {
    name?: unknown;
    cover?: unknown;
    tracks?: unknown;
  };
  const tracks = Array.isArray(body.tracks) ? body.tracks : [];
  return {
    name: typeof body.name === "string" && body.name ? body.name : "Spotify playlist",
    cover: typeof body.cover === "string" ? body.cover : "",
    tracks: tracks.filter((t): t is FetchedPlaylistTrack => isFetchedTrack(t)),
  };
}

/** Checks whether a raw record has the expected shape. */
function isFetchedTrack(value: unknown): value is FetchedPlaylistTrack {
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
 *
 * Raw SpotAPI data normally carries album and cover. In old/incomplete
 * client output an empty album falls to "Spotify", an empty cover to the
 * playlist cover (or the default when that is missing too).
 */
export function mapFetchedTracks(
  tracks: FetchedPlaylistTrack[],
  playlistCover: string,
): ImportedPlaylistTrack[] {
  const fallbackCover = playlistCover || "/covers/demo-01.svg";
  const mapped: ImportedPlaylistTrack[] = [];
  for (const track of tracks) {
    if (!track.id || !track.title) continue;
    mapped.push({
      id: `spotify-${track.id}`,
      source: "spotify",
      spotifyId: track.id,
      spotifyUrl: track.url || `https://open.spotify.com/track/${track.id}`,
      title: track.title,
      artist: track.artist || "Bilinmeyen sanatÃ§Ä±",
      album: track.album || "Spotify",
      duration: Math.round(track.duration),
      cover: track.cover || fallbackCover,
    });
  }
  return mapped;
}

/** Runs the script under `python` and parses the JSON output. */
export function fetchSpotifyPlaylist(playlistId: string): Promise<FetchedPlaylist> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(resolveScriptsDir(), "spotify-playlist.py");
    const child = spawn(pythonBin(), [scriptPath, playlistId], { windowsHide: true });
    let stdout = "";
    let timedOut = false;
    let tooLarge = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, FETCH_TIMEOUT_MS);

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
      // The YouTube side caps its output; this one did not, so a playlist
      // dumped in a shape the parser never expected could grow the heap
      // without end before the timeout fired.
      if (stdout.length > MAX_OUTPUT_BYTES) {
        tooLarge = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("Liste okunamadÄ±: python veya spotDL Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±."));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error("Liste okunamadÄ±: iÅŸlem zaman aÅŸÄ±mÄ±na uÄŸradÄ±."));
        return;
      }
      if (tooLarge) {
        reject(new Error("Liste okunamadÄ±: Ã§Ä±ktÄ± Ã§ok bÃ¼yÃ¼k."));
        return;
      }
      if (code !== 0 && !stdout.trim()) {
        reject(new Error("Liste okunamadÄ±: python veya spotDL Ã§alÄ±ÅŸtÄ±rÄ±lamadÄ±."));
        return;
      }
      try {
        resolve(parsePlaylistScriptOutput(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Liste okunamadÄ±."));
      }
    });
  });
}
