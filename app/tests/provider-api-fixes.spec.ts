import { expect, test } from "@playwright/test";
import { NextRequest } from "next/server";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  isQuotaExceeded,
  lookupYoutubeVideoWithKey,
  searchYoutubeWithKey,
  trendingYoutubeWithKey,
  YoutubeDataApiError,
  YoutubeQuotaExceededError,
} from "../src/lib/youtube-data-api";
import { GET as searchGET } from "../src/app/api/search/route";
import { POST as youtubePlaylistPOST } from "../src/app/api/youtube/playlist/route";
import { POST as spotifyPlaylistPOST } from "../src/app/api/spotify/playlist/route";
import { killAllChildren } from "../src/lib/child-processes";
import {
  classifyYoutubePlaylistError,
  fetchYoutubePlaylist,
  parseYoutubePlaylistOutput,
} from "../src/lib/youtube-playlist-source";
import { fetchSpotifyPlaylist } from "../src/lib/spotify-playlist-source";
import {
  fetchSpotifyPlaylistWeb,
  resetSpotifyTokenCache,
  searchSpotifyTracks,
} from "../src/lib/spotify-web";

const SEARCH_HASH = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PLAYLIST_HASH = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const PLAYLIST_ID = "PL12345678";

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof Request) return input.url;
  return String(input);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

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

function withScriptsDir(scriptName: string, source: string): { restore: () => void; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "turkify-provider-test-"));
  writeFileSync(path.join(dir, scriptName), source, "utf8");
  const previous = process.env.TURKIFY_SCRIPTS_DIR;
  process.env.TURKIFY_SCRIPTS_DIR = dir;
  const previousPython = process.env.TURKIFY_PYTHON;
  if (!previousPython?.trim()) {
    // The copies default to different interpreter names; the test only needs
    // the one this machine actually has.
    process.env.TURKIFY_PYTHON = process.platform === "win32" ? "python" : "python3";
  }
  return {
    dir,
    restore: () => {
      if (previous === undefined) delete process.env.TURKIFY_SCRIPTS_DIR;
      else process.env.TURKIFY_SCRIPTS_DIR = previous;
      if (previousPython === undefined) delete process.env.TURKIFY_PYTHON;
      else process.env.TURKIFY_PYTHON = previousPython;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function spotifyTrack(id: string) {
  return {
    id,
    name: `Track ${id}`,
    artists: { items: [{ profile: { name: "Artist" } }] },
    albumOfTrack: { name: "Album", coverArt: { sources: [] } },
    duration: { totalMilliseconds: 1000 },
  };
}

function spotifyPlaylistPage(ids: string[], totalCount: number, offset: number) {
  return {
    data: {
      playlistV2: {
        __typename: "Playlist",
        name: "Big playlist",
        images: { items: [] },
        content: {
          totalCount,
          pagingInfo: { offset, limit: 100 },
          items: ids.map((id) => ({ itemV2: { data: spotifyTrack(id) } })),
        },
      },
    },
  };
}

/** Mocks the embed/token, web-player bundle and Pathfinder endpoints. */
function mockSpotify(pathfinder: (operation: string, variables: Record<string, unknown>) => unknown): () => void {
  const original = globalThis.fetch;
  const session = {
    props: {
      pageProps: {
        state: { settings: { session: { accessToken: "tok", accessTokenExpirationTimestampMs: 9999999999999 } } },
      },
    },
  };
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.includes("open.spotify.com/embed/")) {
      return new Response(
        `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(session)}</script>`,
        { status: 200 },
      );
    }
    if (url === "https://open.spotify.com/") {
      return new Response(
        '<script src="https://open.spotifycdn.com/cdn/build/web-player/web-player.abcdef12.js"></script>',
        { status: 200 },
      );
    }
    if (url.includes("web-player.abcdef12.js")) {
      return new Response(
        `x("searchTracks","query","${SEARCH_HASH}");y("fetchPlaylist","query","${PLAYLIST_HASH}");`,
        { status: 200 },
      );
    }
    if (url.includes("pathfinder/v2/query")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        operationName: string;
        variables: Record<string, unknown>;
      };
      return json(pathfinder(payload.operationName, payload.variables));
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test("searchYoutubeWithKey throws a non-quota HTTP failure instead of an empty success", async () => {
  const original = globalThis.fetch;
  let keylessCalls = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/search")) {
      return json(
        { error: { code: 403, message: "Forbidden", errors: [{ reason: "accessNotConfigured" }] } },
        403,
      );
    }
    keylessCalls += 1;
    return json(innerTubeSearchPayload());
  }) as typeof fetch;

  try {
    const error = await searchYoutubeWithKey("tarkan", "bad-key", undefined, 20).then(
      () => null,
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(YoutubeDataApiError);
    expect(isQuotaExceeded(error)).toBe(false);
    expect(String(error.message)).toContain("403");
    // The keyless retry is for quota only; a refused key must stay visible.
    expect(keylessCalls).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});

test("searchYoutubeWithKey keeps quota classification when the keyless fallback fails", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/search")) {
      return json(
        { error: { code: 403, message: "Quota exceeded", errors: [{ reason: "quotaExceeded" }] } },
        403,
      );
    }
    throw new Error("keyless offline");
  }) as typeof fetch;

  try {
    const error = await searchYoutubeWithKey("tarkan", "key", undefined, 20).then(
      () => null,
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(YoutubeQuotaExceededError);
    expect(isQuotaExceeded(error)).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("a real quota 403 still falls back to the keyless search", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/search")) {
      return json(
        { error: { code: 403, message: "Quota exceeded", errors: [{ reason: "quotaExceeded" }] } },
        403,
      );
    }
    return json(innerTubeSearchPayload());
  }) as typeof fetch;

  try {
    const page = await searchYoutubeWithKey("tarkan", "key", undefined, 20);
    expect(page.fellBackToWeb).toBe(true);
    expect(page.quotaExceeded).toBe(true);
    expect(page.tracks.map((track) => track.videoId)).toEqual(["song_ok_1"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("lookupYoutubeVideoWithKey only treats a real quota 403 as quota", async () => {
  const original = globalThis.fetch;
  let keylessCalls = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/videos")) {
      return json(
        { error: { code: 403, message: "Forbidden", errors: [{ reason: "ipRefererBlocked" }] } },
        403,
      );
    }
    keylessCalls += 1;
    return json({ videoDetails: { title: "Song", author: "Artist", lengthSeconds: "100" } });
  }) as typeof fetch;

  try {
    const error = await lookupYoutubeVideoWithKey("dQw4w9WgXcQ", "key").then(
      () => null,
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(YoutubeDataApiError);
    expect(isQuotaExceeded(error)).toBe(false);
    expect(keylessCalls).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});

test("lookupYoutubeVideoWithKey falls back to the keyless lookup on a real quota 403", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/videos")) {
      return json(
        { error: { code: 403, message: "Quota exceeded", errors: [{ reason: "quotaExceeded" }] } },
        403,
      );
    }
    return json({ videoDetails: { title: "Song", author: "Artist", lengthSeconds: "100" } });
  }) as typeof fetch;

  try {
    const track = await lookupYoutubeVideoWithKey("dQw4w9WgXcQ", "key");
    expect(track?.videoId).toBe("dQw4w9WgXcQ");
  } finally {
    globalThis.fetch = original;
  }
});

test("trendingYoutubeWithKey drops live broadcasts and uploads over 30 minutes", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    json({
      items: [
        {
          id: "live",
          snippet: { title: "Live", liveBroadcastContent: "live" },
          contentDetails: { duration: "PT5M" },
        },
        {
          id: "long",
          snippet: { title: "Long", liveBroadcastContent: "none" },
          contentDetails: { duration: "PT31M" },
        },
        {
          id: "ok",
          snippet: { title: "Song", liveBroadcastContent: "none" },
          contentDetails: { duration: "PT3M" },
        },
      ],
    })) as typeof fetch;

  try {
    const tracks = await trendingYoutubeWithKey("key", true);
    expect(tracks.map((track) => track.videoId)).toEqual(["ok"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("the search route reports a refused backup key instead of an empty success", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/search")) {
      return json(
        { error: { code: 403, message: "Forbidden", errors: [{ reason: "accessNotConfigured" }] } },
        403,
      );
    }
    return json({ contents: {} });
  }) as typeof fetch;

  try {
    const response = await searchGET(
      new NextRequest("http://localhost/api/search?q=tarkan&sources=youtube", {
        headers: { "x-youtube-api-key": "bad-key" },
      }),
    );
    const body = (await response.json()) as {
      results: unknown[];
      errors?: string[];
      usedBackupKey?: boolean;
      youtubeQuotaExceeded?: boolean;
    };
    expect(body.results).toEqual([]);
    expect(body.errors?.length).toBeGreaterThan(0);
    expect(body.usedBackupKey).not.toBe(true);
    expect(body.youtubeQuotaExceeded).not.toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("the search route keeps the quota flag when both YouTube roads fail", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = urlOf(input);
    if (url.includes("googleapis.com/youtube/v3/search")) {
      return json(
        { error: { code: 403, message: "Quota exceeded", errors: [{ reason: "quotaExceeded" }] } },
        403,
      );
    }
    throw new Error("keyless offline");
  }) as typeof fetch;

  try {
    const response = await searchGET(
      new NextRequest("http://localhost/api/search?q=tarkan&sources=youtube", {
        headers: { "x-youtube-api-key": "key" },
      }),
    );
    const body = (await response.json()) as { errors?: string[]; youtubeQuotaExceeded?: boolean };
    expect(body.youtubeQuotaExceeded).toBe(true);
    expect(body.errors?.length).toBeGreaterThan(0);
  } finally {
    globalThis.fetch = original;
  }
});

test("searchSpotifyTracks does not invent a cursor when the upstream omits it", async () => {
  resetSpotifyTokenCache();
  const restore = mockSpotify((operation) => {
    if (operation !== "searchTracks") throw new Error(`unexpected ${operation}`);
    return {
      data: {
        searchV2: {
          tracksV2: {
            totalCount: 100,
            pagingInfo: {},
            items: [{ item: { data: spotifyTrack("a") } }],
          },
        },
      },
    };
  });

  try {
    const page = await searchSpotifyTracks("tarkan", 0, 20);
    expect(page.tracks.map((track) => track.id)).toEqual(["spotify-a"]);
    expect(page.nextOffset).toBeUndefined();
  } finally {
    restore();
    resetSpotifyTokenCache();
  }
});

test("searchSpotifyTracks passes through a real upstream cursor", async () => {
  resetSpotifyTokenCache();
  const restore = mockSpotify((operation) => {
    if (operation !== "searchTracks") throw new Error(`unexpected ${operation}`);
    return {
      data: {
        searchV2: {
          tracksV2: {
            totalCount: 100,
            pagingInfo: { nextOffset: 40 },
            items: [{ item: { data: spotifyTrack("a") } }],
          },
        },
      },
    };
  });

  try {
    const page = await searchSpotifyTracks("tarkan", 0, 20);
    expect(page.nextOffset).toBe(40);
  } finally {
    restore();
    resetSpotifyTokenCache();
  }
});

test("fetchSpotifyPlaylistWeb pages past a full 100-row page even when totalCount is wrong", async () => {
  resetSpotifyTokenCache();
  const first = Array.from({ length: 100 }, (_, index) => `first-${index}`);
  const second = Array.from({ length: 100 }, (_, index) => `second-${index}`);
  const offsets: number[] = [];
  const restore = mockSpotify((operation, variables) => {
    if (operation !== "fetchPlaylist") throw new Error(`unexpected ${operation}`);
    const offset = Number(variables.offset);
    offsets.push(offset);
    if (offset === 0) return spotifyPlaylistPage(first, 100, 0);
    if (offset === 100) return spotifyPlaylistPage(second, 100, 100);
    if (offset === 200) return spotifyPlaylistPage(["last"], 100, 200);
    return spotifyPlaylistPage([], 100, offset);
  });

  try {
    // Ask for more than Spotify's 100-row cap; the loop must not treat the
    // capped page as the end of the playlist.
    const playlist = await fetchSpotifyPlaylistWeb("37i9dQZF1DXcBWIGoYBM5M", 200);
    expect(playlist.tracks).toHaveLength(201);
    expect(offsets).toEqual([0, 100, 200]);
  } finally {
    restore();
    resetSpotifyTokenCache();
  }
});

test("the Spotify playlist route fallback returns the whole web-paginated list", async () => {
  resetSpotifyTokenCache();
  const first = Array.from({ length: 100 }, (_, index) => `first-${index}`);
  const second = Array.from({ length: 100 }, (_, index) => `second-${index}`);
  const restoreFetch = mockSpotify((operation, variables) => {
    if (operation !== "fetchPlaylist") throw new Error(`unexpected ${operation}`);
    const offset = Number(variables.offset);
    if (offset === 0) return spotifyPlaylistPage(first, 100, 0);
    if (offset === 100) return spotifyPlaylistPage(second, 100, 100);
    if (offset === 200) return spotifyPlaylistPage(["last"], 100, 200);
    return spotifyPlaylistPage([], 100, offset);
  });
  // An empty scripts folder makes the Python/spotDL path fail, which is the
  // branch that used to fall back to a single 100-row web page.
  const scripts = withScriptsDir("unused.py", "");

  try {
    const response = await spotifyPlaylistPOST(
      new NextRequest("http://localhost/api/spotify/playlist", {
        method: "POST",
        body: JSON.stringify({ url: "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M" }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tracks: unknown[] };
    expect(body.tracks).toHaveLength(201);
  } finally {
    scripts.restore();
    restoreFetch();
    resetSpotifyTokenCache();
  }
});

test("the Spotify script stderr is drained while stdout is read", async () => {
  const scripts = withScriptsDir(
    "spotify-playlist.py",
    [
      "import json, sys",
      "sys.stderr.write('x' * 200000)",
      "sys.stderr.flush()",
      "sys.stdout.write(json.dumps({'ok': True, 'name': 'x', 'cover': '', 'tracks': []}) + '\\n')",
    ].join("\n"),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("stderr drain timed out")), 5000);
  });

  try {
    const playlist = await Promise.race([fetchSpotifyPlaylist("37i9dQZF1DXcBWIGoYBM5M"), timeout]);
    expect(playlist.name).toBe("x");
  } finally {
    if (timer) clearTimeout(timer);
    killAllChildren();
    scripts.restore();
  }
});

test("the YouTube playlist parser keeps the script's skipped count", () => {
  const parsed = parseYoutubePlaylistOutput(
    JSON.stringify({
      ok: true,
      name: "Mix",
      cover: "",
      tracks: [
        {
          id: "vid1",
          title: "Song",
          artist: "Artist",
          album: "YouTube",
          duration: 12,
          url: "https://www.youtube.com/watch?v=vid1",
        },
      ],
      skipped: 2,
    }),
  );
  expect(parsed.tracks).toHaveLength(1);
  expect(parsed.skipped).toBe(2);
});

test("YouTube playlist errors separate missing lists from temporary failures", () => {
  expect(classifyYoutubePlaylistError("ERROR: [youtube:tab] PL12345678: The playlist does not exist."))
    .toBe("missing");
  expect(classifyYoutubePlaylistError("ERROR: Video unavailable")).toBe("missing");
  expect(classifyYoutubePlaylistError("HTTP Error 429: Too Many Requests")).toBe("temporary");
  expect(classifyYoutubePlaylistError("HTTP Error 503")).toBe("temporary");
  expect(classifyYoutubePlaylistError("unrelated 4040 failure")).toBe("unknown");
});

test("the YouTube playlist route reports script-skipped entries", async () => {
  const scripts = withScriptsDir(
    "youtube-playlist.py",
    [
      "import json",
      "print(json.dumps({'ok': True, 'name': 'Mix', 'cover': '', 'tracks': [{'id': 'vid1', 'title': 'Song', 'artist': 'Artist', 'album': 'YouTube', 'duration': 12, 'url': 'https://www.youtube.com/watch?v=vid1'}], 'skipped': 2}))",
    ].join("\n"),
  );

  try {
    const response = await youtubePlaylistPOST(
      new NextRequest("http://localhost/api/youtube/playlist", {
        method: "POST",
        body: JSON.stringify({ url: `https://www.youtube.com/playlist?list=${PLAYLIST_ID}` }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tracks: unknown[]; skipped: number };
    expect(body.tracks).toHaveLength(1);
    expect(body.skipped).toBe(2);
  } finally {
    scripts.restore();
  }
});

test("the YouTube playlist route maps 'does not exist' to 404", async () => {
  const scripts = withScriptsDir(
    "youtube-playlist.py",
    [
      "import json, sys",
      "print(json.dumps({'ok': False, 'error': 'ERROR: [youtube:tab] PL12345678: The playlist does not exist.'}))",
      "sys.exit(1)",
    ].join("\n"),
  );

  try {
    const response = await youtubePlaylistPOST(
      new NextRequest("http://localhost/api/youtube/playlist", {
        method: "POST",
        body: JSON.stringify({ url: `https://www.youtube.com/playlist?list=${PLAYLIST_ID}` }),
      }),
    );
    expect(response.status).toBe(404);
  } finally {
    scripts.restore();
  }
});

test("aborting a YouTube playlist fetch kills the script child", async () => {
  const scripts = withScriptsDir("youtube-playlist.py", "import time\ntime.sleep(30)\n");
  const controller = new AbortController();
  const started = Date.now();
  const pending = fetchYoutubePlaylist(PLAYLIST_ID, controller.signal);
  setTimeout(() => controller.abort(), 100);

  try {
    await expect(pending).rejects.toThrow(/iptal/i);
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    killAllChildren();
    scripts.restore();
  }
});