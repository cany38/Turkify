import { NextRequest, NextResponse } from "next/server";
import type { ImportedPlaylistTrack } from "../../../../lib/types";
import { readBodyWithinLimit } from "../../../../lib/body-limit";
import {
  fetchSpotifyPlaylist,
  mapFetchedTracks,
} from "../../../../lib/spotify-playlist-source";
import { fetchSpotifyPlaylistWeb } from "../../../../lib/spotify-web";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;

export function extractSpotifyId(
  value: string,
  type: "track" | "album" | "artist" | "playlist",
): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const regex = new RegExp(`(?:${type}[/:])([A-Za-z0-9]{10,40})(?:[/?&#]|$)`);
  const match = trimmed.match(regex);
  if (match?.[1]) return match[1];
  if (/^[A-Za-z0-9]{10,40}$/.test(trimmed)) return trimmed;
  return null;
}

export function extractPlaylistId(value: string): string | null {
  return extractSpotifyId(value, "playlist");
}

export function extractTrackId(value: string): string | null {
  return extractSpotifyId(value, "track");
}

export function extractAlbumId(value: string): string | null {
  return extractSpotifyId(value, "album");
}

export function extractArtistId(value: string): string | null {
  return extractSpotifyId(value, "artist");
}

interface SpotifyApiPlaylistTrack {
  id: string;
  name: string;
  type?: string;
  artists?: { name: string }[];
  album?: { name: string; images?: { url: string }[] };
  duration_ms?: number;
  external_urls?: { spotify?: string };
}

export function mapPlaylistTrack(track: SpotifyApiPlaylistTrack): ImportedPlaylistTrack {
  return {
    id: `spotify-${track.id}`,
    source: "spotify",
    spotifyId: track.id,
    spotifyUrl: track.external_urls?.spotify ?? `https://open.spotify.com/track/${track.id}`,
    title: track.name,
    artist: track.artists?.map((artist) => artist.name).join(", ") || "Bilinmeyen sanatçı",
    album: track.album?.name ?? "Spotify",
    duration: Math.round((track.duration_ms ?? 0) / 1000),
    cover: track.album?.images?.[0]?.url ?? "/covers/demo-01.svg",
  };
}

export async function POST(request: NextRequest) {
  const raw = await readBodyWithinLimit(request, MAX_BODY_BYTES);
  if (raw === null) {
    return NextResponse.json({ error: "Istek govdesi cok buyuk." }, { status: 413 });
  }
  let body: { url?: string } | null = null;
  try {
    body = JSON.parse(raw) as { url?: string };
  } catch {
    body = null;
  }
  const id = typeof body?.url === "string" ? extractPlaylistId(body.url) : null;
  if (!id) {
    return NextResponse.json(
      { error: "Geçerli bir Spotify playlist bağlantısı yapıştır." },
      { status: 400 },
    );
  }
  try {
    let tracks: ImportedPlaylistTrack[] = [];
    let playlistName = "Spotify playlist";
    let playlistCover: string | undefined;
    let skipped = 0;

    try {
      // First try the script path
      const fetched = await fetchSpotifyPlaylist(id);
      playlistName = fetched.name || playlistName;
      playlistCover = fetched.cover || undefined;
      tracks = mapFetchedTracks(fetched.tracks, fetched.cover);
      skipped = fetched.tracks.length - tracks.length;

      // A script that stops near 100 tracks is the unpaginated boundary; a
      // skipped podcast or local row can leave 99 or 98, so the web player
      // pathfinder pages the rest.
      if (fetched.tracks.length >= 95 && fetched.tracks.length <= 100) {
        try {
          const webPl = await fetchSpotifyPlaylistWeb(id);
          if (webPl.tracks.length > tracks.length) {
            playlistName = webPl.name || playlistName;
            playlistCover = webPl.cover || playlistCover;
            tracks = webPl.tracks.map((t) => ({
              id: t.id,
              source: "spotify",
              spotifyId: t.id.replace(/^spotify-/, ""),
              spotifyUrl: t.externalUrl,
              title: t.title,
              artist: t.artist,
              album: t.album,
              duration: t.duration,
              cover: t.cover,
            }));
            skipped = 0;
          }
        } catch {
          // If web player query fails, keep the 100 tracks from script
        }
      }
    } catch {
      // Script failed: fall back to web player Pathfinder directly
      const webPl = await fetchSpotifyPlaylistWeb(id);
      playlistName = webPl.name || playlistName;
      playlistCover = webPl.cover || undefined;
      tracks = webPl.tracks.map((t) => ({
        id: t.id,
        source: "spotify",
        spotifyId: t.id.replace(/^spotify-/, ""),
        spotifyUrl: t.externalUrl,
        title: t.title,
        artist: t.artist,
        album: t.album,
        duration: t.duration,
        cover: t.cover,
      }));
      skipped = 0;
    }

    return NextResponse.json({
      id,
      name: playlistName,
      cover: playlistCover,
      tracks,
      skipped,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Spotify playlist okunamadı.";
    if (/bulunamad[ıi]|not found|404|gizli/i.test(message)) {
      return NextResponse.json(
        { error: "Liste bulunamadı ya da gizli. Public olduğundan emin ol." },
        { status: 404 },
      );
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
