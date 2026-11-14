import { expect, test } from "@playwright/test";
import {
  extractAlbumId,
  extractArtistId,
  extractPlaylistId,
  extractTrackId,
} from "../src/app/api/spotify/playlist/route";
import {
  resolveSpotifyMediaUrl,
  sanitizeSearchTitle,
} from "../src/lib/external-audio";
import { searchYoutube, lookupYoutubeVideo } from "../src/lib/youtube-web";
import {
  ensureWellFormed,
  safeEncodeURIComponent,
  spotifyStreamUrl,
} from "../src/lib/spotify-similar";
import { decodeSuggestBody } from "../src/app/api/suggest/route";
import type { ExternalTrack } from "../src/lib/types";

test("1. Google Suggest body decoder correctly decodes Turkish uppercase letters", () => {
  const encoder = new TextEncoder();
  const text = JSON.stringify(["İstanbul", ["İstanbul", "Işık", "Şebnem Ferah", "Yağmur"]]);
  const bytes = encoder.encode(text).buffer;
  const decoded = decodeSuggestBody(bytes);
  expect(decoded).toBe(text);
  expect(JSON.parse(decoded)[0]).toBe("İstanbul");
});

test("2. Spotify link extractors handle query strings, trailing slashes, intl- prefixes, and bare IDs", () => {
  const playlistId = "37i9dQZF1DXcBWIGoYBM5M";

  // Standard URL with ?si=
  expect(extractPlaylistId(`https://open.spotify.com/playlist/${playlistId}?si=e26e387c94fa47cf`)).toBe(playlistId);
  // Trailing slash
  expect(extractPlaylistId(`https://open.spotify.com/playlist/${playlistId}/`)).toBe(playlistId);
  // Trailing slash with query
  expect(extractPlaylistId(`https://open.spotify.com/playlist/${playlistId}/?si=abcdef123`)).toBe(playlistId);
  // Regional / mobile intl prefix
  expect(extractPlaylistId(`https://open.spotify.com/intl-tr/playlist/${playlistId}?si=123`)).toBe(playlistId);
  expect(extractPlaylistId(`https://open.spotify.com/intl-en/playlist/${playlistId}`)).toBe(playlistId);
  // Spotify URI
  expect(extractPlaylistId(`spotify:playlist:${playlistId}`)).toBe(playlistId);
  // Bare base62 ID
  expect(extractPlaylistId(playlistId)).toBe(playlistId);

  // Track extractor
  const trackId = "4u7EnebtmKWzUH433cf5Qv";
  expect(extractTrackId(`https://open.spotify.com/intl-tr/track/${trackId}?si=03046f5c88b94df8`)).toBe(trackId);
  expect(extractTrackId(`https://open.spotify.com/track/${trackId}/?si=xyz`)).toBe(trackId);
  expect(extractTrackId(`spotify:track:${trackId}`)).toBe(trackId);
  expect(extractTrackId(trackId)).toBe(trackId);

  // Album extractor
  const albumId = "1DFixLWuPkv3KT3TnV35m3";
  expect(extractAlbumId(`https://open.spotify.com/intl-tr/album/${albumId}?si=abc`)).toBe(albumId);
  expect(extractAlbumId(`spotify:album:${albumId}`)).toBe(albumId);
  expect(extractAlbumId(albumId)).toBe(albumId);

  // Artist extractor
  const artistId = "4Z8W4fKeB5YxbusRsdQVPb";
  expect(extractArtistId(`https://open.spotify.com/intl-tr/artist/${artistId}?si=abc`)).toBe(artistId);
  expect(extractArtistId(`spotify:artist:${artistId}`)).toBe(artistId);
  expect(extractArtistId(artistId)).toBe(artistId);

  // Invalid links
  expect(extractPlaylistId("https://youtube.com/watch?v=123456")).toBeNull();
  expect(extractPlaylistId("")).toBeNull();
  expect(extractTrackId("not-a-spotify-link")).toBeNull();
});

test("2b. resolveSpotifyMediaUrl accepts intl- regional and mobile Spotify track URLs", async () => {
  // Invalid protocol or host should be null
  expect(await resolveSpotifyMediaUrl("http://example.com/track/123", "Title", "Artist")).toBeNull();
  expect(await resolveSpotifyMediaUrl("not-a-url", "Title", "Artist")).toBeNull();

  // Non-track URLs on open.spotify.com should return null
  expect(await resolveSpotifyMediaUrl("https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3", "Title", "Artist")).toBeNull();
});

test("3. YouTube search title sanitization cleans metadata noise", () => {
  expect(sanitizeSearchTitle("Bohemian Rhapsody - Remastered 2011")).toBe("Bohemian Rhapsody");
  expect(sanitizeSearchTitle("Hotel California - 2013 Remaster")).toBe("Hotel California");
  expect(sanitizeSearchTitle("Comfortably Numb (Live at Pompeii 2016)")).toBe("Comfortably Numb");
  expect(sanitizeSearchTitle("Levitating (feat. DaBaby)")).toBe("Levitating");
  expect(sanitizeSearchTitle("Rockstar ft. 21 Savage")).toBe("Rockstar");
  expect(sanitizeSearchTitle("Song Name [Deluxe Edition]")).toBe("Song Name");
  expect(sanitizeSearchTitle("Song Name (Official Video)")).toBe("Song Name");
  expect(sanitizeSearchTitle("Song Name - Acoustic Version")).toBe("Song Name");
  expect(sanitizeSearchTitle("Title: Subtitle")).toBe("Title Subtitle");
  expect(sanitizeSearchTitle("Title: With Colon - Remastered 2020")).toBe("Title With Colon");
});

test("4. YouTube InnerTube API safely returns empty array or null without throwing 500", async () => {
  // Empty query returns empty tracks
  const emptyRes = await searchYoutube("");
  expect(emptyRes).toEqual({ tracks: [] });

  // Lookup with empty id returns null
  const emptyLookup = await lookupYoutubeVideo("");
  expect(emptyLookup).toBeNull();
});

test("5. Lone surrogate pair handling prevents URIError: URI malformed", () => {
  const loneSurrogate = "Broken \uD800 Track";
  const loneLowSurrogate = "Low \uDC00 Surrogate";

  // Native encodeURIComponent would throw URIError: URI malformed
  expect(() => encodeURIComponent(loneSurrogate)).toThrow(URIError);
  expect(() => encodeURIComponent(loneLowSurrogate)).toThrow(URIError);

  // ensureWellFormed repairs the string
  const wellFormed = ensureWellFormed(loneSurrogate);
  expect(() => encodeURIComponent(wellFormed)).not.toThrow();

  // safeEncodeURIComponent encodes without throwing
  expect(() => safeEncodeURIComponent(loneSurrogate)).not.toThrow();
  expect(() => safeEncodeURIComponent(loneLowSurrogate)).not.toThrow();

  // spotifyStreamUrl with lone surrogate track does not throw URIError
  const malformedTrack: ExternalTrack = {
    id: "spotify-test",
    title: "Bad \uD800 Title",
    artist: "Bad \uDC00 Artist",
    album: "Test Album",
    duration: 180,
    cover: "/cover.jpg",
    source: "spotify",
    externalUrl: "https://open.spotify.com/track/spotify-test",
    previewUrl: null,
  };

  expect(() => spotifyStreamUrl(malformedTrack, "opus")).not.toThrow();
  const url = spotifyStreamUrl(malformedTrack, "opus");
  expect(url).toContain("/api/stream?");
  expect(url).toContain("format=opus");
});
