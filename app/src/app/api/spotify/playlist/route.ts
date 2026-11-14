import { NextRequest, NextResponse } from "next/server";
import type { ImportedPlaylistTrack } from "../../../../lib/types";
import {
  fetchSpotifyPlaylist,
  mapFetchedTracks,
} from "../../../../lib/spotify-playlist-source";

export const dynamic = "force-dynamic";

export function extractPlaylistId(value: string): string | null {
  const match = value.trim().match(/(?:playlist[/:])([A-Za-z0-9]+)(?:[/?&#]|$)/);
  return match?.[1] ?? null;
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
  const body = (await request.json().catch(() => null)) as { url?: string } | null;
  const id = body?.url ? extractPlaylistId(body.url) : null;
  if (!id) {
    return NextResponse.json(
      { error: "Geçerli bir Spotify playlist bağlantısı yapıştır." },
      { status: 400 },
    );
  }
  try {
    // The list reads through spotDL's own ids; no user key needed, and the
    // client pages internally.
    const fetched = await fetchSpotifyPlaylist(id);
    const tracks = mapFetchedTracks(fetched.tracks, fetched.cover);
    // Album and cover come with each track from the same read.
    const skipped = fetched.tracks.length - tracks.length;
    return NextResponse.json({
      id,
      name: fetched.name || "Spotify playlist",
      cover: fetched.cover || undefined,
      tracks,
      skipped,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Spotify playlist okunamadı.";
    // A spotDL "not found" means a private/wrong id; the body stays fixed.
    if (/bulunamad[ıi]|not found|404|gizli/i.test(message)) {
      return NextResponse.json(
        { error: "Liste bulunamadı ya da gizli. Public olduğundan emin ol." },
        { status: 404 },
      );
    }
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
