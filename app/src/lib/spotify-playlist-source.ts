import { spawn } from "child_process";
import path from "path";
import { StringDecoder } from "string_decoder";
import { resolveScriptsDir } from "./data-dir";
import { registerChild, killChildTree } from "./child-processes";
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
  /** Entries the source skipped before writing `tracks`, when it reports them. */
  skipped?: number;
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
    throw new Error("Liste okunamadı: python veya spotDL çalıştırılamadı.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Liste okunamadı: python veya spotDL çalıştırılamadı.");
  }
  const record = parsed as { ok?: unknown; error?: unknown };
  if (record.ok !== true) {
    const detail =
      typeof record.error === "string" && record.error.trim()
        ? record.error.trim().slice(0, 200)
        : "Spotify playlist okunamadı.";
    throw new Error(`Liste okunamadı: ${detail}`);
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
      artist: track.artist || "Bilinmeyen sanatçı",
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

    // spotDL logs warnings to stderr; an unread pipe fills at 64 KB and
    // deadlocks the child until the timeout fires.
    child.stderr?.resume();
    child.stdout?.on("data", (d: Buffer) => {
      stdout += decoder.write(d);
      // The YouTube side caps its output; this one did not, so a playlist
      // dumped in a shape the parser never expected could grow the heap
      // without end before the timeout fired.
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
      reject(new Error("Liste okunamadı: python veya spotDL çalıştırılamadı."));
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
        reject(new Error("Liste okunamadı: python veya spotDL çalıştırılamadı."));
        return;
      }
      try {
        resolve(parsePlaylistScriptOutput(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Liste okunamadı."));
      }
    });
  });
}
