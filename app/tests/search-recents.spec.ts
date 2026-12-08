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
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear?.();
  }
});

test("removeSearchRecent only affects search recents and leaves other storage intact", () => {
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
      },
    };
  }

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

function installRecentStorage(entry: Record<string, unknown>): void {
  const store: Record<string, string> = {
    "turkify:search-recents:v1": JSON.stringify([entry]),
  };
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      removeItem: (key: string) => {
        delete store[key];
      },
      clear: () => {
        for (const key of Object.keys(store)) delete store[key];
      },
    },
  };
}

test("an old youtube id record repairs its videoId and external URL", () => {
  installRecentStorage({
    id: "youtube-dQw4w9WgXcQ",
    title: "Old YouTube",
    artist: "Channel",
    album: "YouTube",
    duration: 200,
    cover: "",
    source: "youtube",
  });

  expect(readSearchRecents()[0]).toMatchObject({
    videoId: "dQw4w9WgXcQ",
    externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  });
});

test("an Instagram recent without a stored URL gets its canonical external URL", () => {
  installRecentStorage({
    id: "instagram-abcde",
    title: "Reel",
    artist: "Creator",
    album: "Instagram",
    duration: 30,
    cover: "",
    source: "instagram",
    shortcode: "abcde",
  });

  expect(readSearchRecents()[0]).toMatchObject({
    shortcode: "abcde",
    externalUrl: "https://www.instagram.com/p/abcde/",
  });
});
