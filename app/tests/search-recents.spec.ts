import { expect, test } from "@playwright/test";

import {
  readSearchRecents,
  removeSearchRecent,
} from "../src/lib/search-recents";
import type { ExternalTrack } from "../src/lib/types";

const mockTrack1: ExternalTrack = {
  id: "track-1",
  title: "Song 1",
  artist: "Artist 1",
  album: "Album 1",
  duration: 180,
  cover: "https://example.com/cover1.jpg",
  source: "spotify",
  externalUrl: "https://open.spotify.com/track/1",
  previewUrl: null,
};

const mockTrack2: ExternalTrack = {
  id: "track-2",
  title: "Song 2",
  artist: "Artist 2",
  album: "Album 2",
  duration: 200,
  cover: "https://example.com/cover2.jpg",
  source: "youtube",
  videoId: "yt-1",
  externalUrl: "https://youtube.com/watch?v=yt-1",
};

test.beforeEach(() => {
  if (typeof window === "undefined") {
    const store: Record<string, string> = {};
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => {
          store[k] = v;
        },
        removeItem: (k: string) => {
          delete store[k];
        },
        clear: () => {
          for (const key of Object.keys(store)) delete store[key];
        },
      },
    };
  }
  if (window.localStorage) {
    window.localStorage.clear();
  }
});

test("removeSearchRecent only affects search recents and leaves other storage intact", () => {

  // Pre-populate recents, liked songs, playlists, and listening history
  window.localStorage.setItem("turkify:search-recents:v1", JSON.stringify([mockTrack1, mockTrack2]));
  window.localStorage.setItem("turkify:liked-songs:v1", JSON.stringify([mockTrack1.id]));
  window.localStorage.setItem("turkify:playlists:v1", JSON.stringify([{ id: "pl-1", trackIds: [mockTrack1.id] }]));
  window.localStorage.setItem("turkify:listening-history:v1", JSON.stringify([{ id: mockTrack1.id, playCount: 5 }]));

  // Remove track 1 from recents
  removeSearchRecent(mockTrack1.id);

  // Recents should no longer have track 1
  expect(readSearchRecents()).toEqual([mockTrack2]);

  // Liked songs, playlists, listening history must be completely untouched
  expect(JSON.parse(window.localStorage.getItem("turkify:liked-songs:v1")!)).toEqual([mockTrack1.id]);
  expect(JSON.parse(window.localStorage.getItem("turkify:playlists:v1")!)).toEqual([{ id: "pl-1", trackIds: [mockTrack1.id] }]);
  expect(JSON.parse(window.localStorage.getItem("turkify:listening-history:v1")!)).toEqual([{ id: mockTrack1.id, playCount: 5 }]);
});

test("an old youtube-<id> record is repaired into a playable video on read", () => {
  // Older builds stored the record id but not the video id or URL; playback
  // and Search Radio both need the exact video, so reading repairs them.
  window.localStorage.setItem(
    "turkify:search-recents:v1",
    JSON.stringify([
      {
        id: "youtube-dQw4w9WgXcQ",
        title: "Never Gonna Give You Up",
        artist: "Rick Astley",
        album: "Whenever You Need Somebody",
        duration: 213,
        cover: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        source: "youtube",
      },
    ]),
  );

  const [recent] = readSearchRecents();
  expect(recent?.source).toBe("youtube");
  if (recent?.source !== "youtube") return;
  expect(recent.videoId).toBe("dQw4w9WgXcQ");
  expect(recent.externalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
});

test("a stored videoId wins over the id, and a foreign id is left alone", () => {
  window.localStorage.setItem(
    "turkify:search-recents:v1",
    JSON.stringify([
      {
        id: "youtube-oldRecord01",
        title: "Song",
        artist: "Artist",
        cover: "/covers/demo-01.svg",
        source: "youtube",
        videoId: "exactVideo01",
      },
      {
        id: "youtube-way-too-long-to-ever-be-a-video-id",
        title: "Song",
        artist: "Artist",
        cover: "/covers/demo-01.svg",
        source: "youtube",
      },
    ]),
  );

  const [stored, broken] = readSearchRecents();
  expect(stored?.source === "youtube" ? stored.videoId : null).toBe("exactVideo01");
  // Too long to be a video id: no invention, no broken URL.
  expect(broken?.source === "youtube" ? broken.videoId : null).toBe("");
  expect(broken?.source === "youtube" ? broken.externalUrl : null).toBe("");
});

test("an Instagram recent without a URL falls back to the shortcode's page", () => {
  window.localStorage.setItem(
    "turkify:search-recents:v1",
    JSON.stringify([
      {
        id: "instagram-ABCDE12345",
        title: "Reel",
        artist: "Creator",
        cover: "/covers/demo-01.svg",
        source: "instagram",
        shortcode: "ABCDE12345",
      },
      {
        id: "instagram-ABCDE12346",
        title: "Reel 2",
        artist: "Creator",
        cover: "/covers/demo-01.svg",
        source: "instagram",
        shortcode: "ABCDE12346",
        externalUrl: "https://www.instagram.com/reel/ABCDE12346/",
      },
    ]),
  );

  const [repaired, kept] = readSearchRecents();
  expect(repaired?.source === "instagram" ? repaired.externalUrl : null).toBe(
    "https://www.instagram.com/p/ABCDE12345/",
  );
  expect(kept?.source === "instagram" ? kept.externalUrl : null).toBe(
    "https://www.instagram.com/reel/ABCDE12346/",
  );
});
