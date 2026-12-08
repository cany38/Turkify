import { expect, test } from "@playwright/test";

import {
  cleanTitleArtist,
  findChunkUrl,
  mapPathfinderTrack,
  parseEmbedSession,
  SIMILAR_MIN_SPOTIFY_RESULTS,
  similarSeedNames,
} from "../src/lib/spotify-web";

function embedPage(session: unknown): string {
  const data = { props: { pageProps: { state: { settings: { session } } } } };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></html>`;
}

test("the anonymous token and its expiry come out of an embed page", () => {
  expect(parseEmbedSession(embedPage({ accessToken: "BQA-token", accessTokenExpirationTimestampMs: 1790000000000 })))
    .toEqual({ token: "BQA-token", expiresAt: 1790000000000 });
  expect(parseEmbedSession(embedPage({ accessToken: "BQA-token" }))).toEqual({ token: "BQA-token", expiresAt: null });
  // A missing list answers 200 with no session at all.
  expect(parseEmbedSession(embedPage(undefined))).toBeNull();
  expect(parseEmbedSession("<html></html>")).toBeNull();
});

test("a lazily loaded route chunk is found by name, whichever map comes first", () => {
  const main = 'x={12:"xpui-routes-artist",34:"xpui-routes-search"};y={12:"9f3a10bc",34:"f03d1eec"};';
  expect(findChunkUrl(main, "xpui-routes-search"))
    .toBe("https://open.spotifycdn.com/cdn/build/web-player/xpui-routes-search.f03d1eec.js");
  const swapped = 'y={34:"f03d1eec",12:"9f3a10bc"};x={34:"xpui-routes-search",12:"xpui-routes-artist"};';
  expect(findChunkUrl(swapped, "xpui-routes-search"))
    .toBe("https://open.spotifycdn.com/cdn/build/web-player/xpui-routes-search.f03d1eec.js");
  expect(findChunkUrl(main, "xpui-routes-unknown")).toBeNull();
});

test("a web player track becomes the search result shape", () => {
  const track = mapPathfinderTrack({
    id: "0k8ezY3B5dO9KsSz9dHCXz",
    name: "İstanbul",
    artists: { items: [{ profile: { name: "Duman" } }, { profile: { name: "Guest" } }] },
    albumOfTrack: {
      name: "Eski Köprünün Altında",
      coverArt: {
        sources: [
          { url: "https://i.scdn.co/image/small", width: 64 },
          { url: "https://i.scdn.co/image/big", width: 640 },
          { url: "https://i.scdn.co/image/mid", width: 300 },
        ],
      },
    },
    duration: { totalMilliseconds: 98200 },
  });
  expect(track).toEqual({
    id: "spotify-0k8ezY3B5dO9KsSz9dHCXz",
    title: "İstanbul",
    artist: "Duman, Guest",
    album: "Eski Köprünün Altında",
    duration: 98,
    cover: "https://i.scdn.co/image/big",
    source: "spotify",
    externalUrl: "https://open.spotify.com/track/0k8ezY3B5dO9KsSz9dHCXz",
    previewUrl: null,
  });
});

test("artist page tracks without sizes or album name still map", () => {
  const track = mapPathfinderTrack({
    uri: "spotify:track:4uqlFpMPTKO6uAsX6qvK0l",
    name: "Her Şeyi Yak",
    artists: { items: [{ profile: { name: "Duman" } }] },
    albumOfTrack: {
      coverArt: {
        sources: [
          { url: "https://i.scdn.co/image/ab67616d00001e02aaaa" },
          { url: "https://i.scdn.co/image/ab67616d0000b273aaaa" },
        ],
      },
    },
    trackDuration: { totalMilliseconds: 270280 },
  });
  expect(track?.id).toBe("spotify-4uqlFpMPTKO6uAsX6qvK0l");
  expect(track?.album).toBe("Spotify");
  expect(track?.duration).toBe(270);
  expect(track?.cover).toBe("https://i.scdn.co/image/ab67616d0000b273aaaa");
});

test("records without an id or a title are dropped", () => {
  expect(mapPathfinderTrack({ name: "No id" })).toBeNull();
  expect(mapPathfinderTrack({ id: "abc", name: "  " })).toBeNull();
  expect(mapPathfinderTrack(null)).toBeNull();
});

test("similar seeds drop channel dress and placeholders, trying a comma name whole first", () => {
  expect(similarSeedNames("TarkanVEVO")).toEqual(["Tarkan"]);
  expect(similarSeedNames("Sezen Aksu - Topic")).toEqual(["Sezen Aksu"]);
  expect(similarSeedNames("Tyler, The Creator")).toEqual(["Tyler, The Creator", "Tyler"]);
  expect(similarSeedNames("Tyler, The Creator, Kali Uchis"))
    .toEqual(["Tyler, The Creator, Kali Uchis", "Tyler, The Creator", "Tyler"]);
  expect(similarSeedNames("Mabel Matiz")).toEqual(["Mabel Matiz"]);
  expect(similarSeedNames("Bilinmeyen sanatçı")).toEqual([]);
  expect(similarSeedNames("YouTube")).toEqual([]);
  expect(similarSeedNames("UNKNOWN ARTIST")).toEqual([]);
  expect(similarSeedNames("  ")).toEqual([]);
});

test("a channel upload's title names the real artist seed", () => {
  expect(cleanTitleArtist("playboi carti - cathedral (prod. yngcloud) (Reversed intro + slowed)"))
    .toBe("playboi carti");
  expect(cleanTitleArtist("Cathedral")).toBe("");
  expect(cleanTitleArtist("Slowed - Reverb")).toBe("");
  expect(cleanTitleArtist("Yesterday - Remastered 2009")).toBe("");
  expect(cleanTitleArtist("Song - Live")).toBe("");
  expect(similarSeedNames("YouTube", "Yesterday - Remastered 2009")).toEqual([]);
  expect(similarSeedNames("YouTube", "playboi carti - cathedral (prod. yngcloud)"))
    .toEqual(["playboi carti"]);
  expect(similarSeedNames("JohnnysEgo", "playboi carti - cathedral (prod. yngcloud)"))
    .toEqual(["JohnnysEgo", "playboi carti"]);
  expect(similarSeedNames("YouTube", "JohnnysEgo / playboi carti - cathedral"))
    .toEqual(["JohnnysEgo / playboi carti", "JohnnysEgo", "playboi carti"]);
  expect(SIMILAR_MIN_SPOTIFY_RESULTS).toBe(3);
});
