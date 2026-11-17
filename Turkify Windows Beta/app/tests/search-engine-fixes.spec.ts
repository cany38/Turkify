import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";

import { GET } from "../src/app/api/search/route";
import { resetSpotifyTokenCache } from "../src/lib/spotify-web";
import { searchYoutube } from "../src/lib/youtube-web";

const SEARCH_HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function innerTubeSearchPayload() {
  return {
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId: "song_ok_1",
                        title: { runs: [{ text: "Normal Song" }] },
                        lengthText: { simpleText: "3:45" },
                        ownerText: { runs: [{ text: "Artist" }] },
                        thumbnail: { thumbnails: [{ url: "https://img.example/1.jpg" }] },
                      },
                    },
                    {
                      videoRenderer: {
                        videoId: "vlog_45m",
                        title: { runs: [{ text: "45 Min Vlog" }] },
                        lengthText: { simpleText: "45:00" },
                        ownerText: { runs: [{ text: "Channel" }] },
                        thumbnail: { thumbnails: [{ url: "https://img.example/2.jpg" }] },
                      },
                    },
                    {
                      videoRenderer: {
                        videoId: "live_badge",
                        title: { runs: [{ text: "7/24 Radyo" }] },
                        badges: [{ metadataBadgeRenderer: { style: "BADGE_STYLE_TYPE_LIVE_NOW" } }],
                        ownerText: { runs: [{ text: "Radio" }] },
                        thumbnail: { thumbnails: [{ url: "https://img.example/3.jpg" }] },
                      },
                    },
                    {
                      videoRenderer: {
                        videoId: "live_overlay",
                        title: { runs: [{ text: "Canli Yayin" }] },
                        thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: "LIVE", text: { simpleText: "CANLI" } } }],
                        ownerText: { runs: [{ text: "TV" }] },
                        thumbnail: { thumbnails: [{ url: "https://img.example/4.jpg" }] },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
}

test("youtube search skips live broadcasts and uploads over 30 minutes in music mode", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(innerTubeSearchPayload()), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    const music = await searchYoutube("test query", undefined, undefined, { podcast: false });
    expect(music.tracks.map((track) => track.videoId)).toEqual(["song_ok_1"]);

    const podcast = await searchYoutube("test query", undefined, undefined, { podcast: true });
    expect(podcast.tracks.map((track) => track.videoId)).toEqual(["song_ok_1", "vlog_45m"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mixed search requests 20 Spotify tracks instead of 5 so Pathfinder does not truncate results", async () => {
  const originalFetch = globalThis.fetch;
  const requestedLimits: number[] = [];
  resetSpotifyTokenCache();

  globalThis.fetch = (async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.includes("open.spotify.com/embed/")) {
      const data = { props: { pageProps: { state: { settings: { session: { accessToken: "tok", accessTokenExpirationTimestampMs: 9999999999999 } } } } } };
      return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`, { status: 200 });
    }
    if (url === "https://open.spotify.com/") {
      return new Response('<script src="https://open.spotifycdn.com/cdn/build/web-player/web-player.abcdef12.js"></script>', { status: 200 });
    }
    if (url.includes("web-player.abcdef12.js")) {
      return new Response('{1:"xpui-routes-search"};{1:"12345678"};', { status: 200 });
    }
    if (url.includes("xpui-routes-search.12345678.js")) {
      return new Response(`e("searchTracks","query","${SEARCH_HASH}")`, { status: 200 });
    }
    if (url.includes("pathfinder/v2/query")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { variables?: { limit?: number } };
      if (typeof payload.variables?.limit === "number") requestedLimits.push(payload.variables.limit);
      return new Response(
        JSON.stringify({
          data: {
            searchV2: {
              tracksV2: {
                items: [
                  {
                    item: {
                      data: {
                        id: "1111111111111111111111",
                        name: "Geceler",
                        artists: { items: [{ profile: { name: "Ezhel" } }] },
                        albumOfTrack: { name: "Müptezhel", coverArt: { sources: [{ url: "https://img.example/s.jpg", width: 300 }] } },
                        duration: { totalMilliseconds: 200_000 },
                      },
                    },
                  },
                ],
                pagingInfo: { nextOffset: 20 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("youtubei/v1/search")) {
      return new Response(JSON.stringify(innerTubeSearchPayload()), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    const res = await GET(new NextRequest("http://localhost/api/search?q=ezhel+geceler&sources=spotify,youtube"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ id: string }> };
    expect(requestedLimits).toEqual([20]);
    expect(body.results.map((item) => item.id)).toContain("spotify-1111111111111111111111");
  } finally {
    resetSpotifyTokenCache();
    globalThis.fetch = originalFetch;
  }
});
