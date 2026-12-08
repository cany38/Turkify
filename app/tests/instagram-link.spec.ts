import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  canonicalInstagramUrl,
  isAllowedInstagramMediaUrl,
  isPrivateOrLocalHost,
  parseInstagramUrl,
} from "../src/lib/instagram-link";
import { DEFAULT_SEARCH_SOURCES } from "../src/lib/search-mode";
import { readStreamTarget } from "../src/lib/stream-resolve";

const CASES: [string, string, string][] = [
  ["https://www.instagram.com/reel/ABCDE12345/?igsh=tracking", "ABCDE12345", "https://www.instagram.com/reel/ABCDE12345/"],
  ["https://www.instagram.com/reels/ABCDE12345/", "ABCDE12345", "https://www.instagram.com/reel/ABCDE12345/"],
  ["https://instagram.com/p/ABCDE12345/?utm_source=x", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://m.instagram.com/tv/ABCDE12345/", "ABCDE12345", "https://www.instagram.com/tv/ABCDE12345/"],
  ["https://www.instagram.com/share/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://www.instagram.com/share/reel/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
  ["https://instagr.am/p/ABCDE12345", "ABCDE12345", "https://www.instagram.com/p/ABCDE12345/"],
];

test("Instagram URL forms are parsed and canonicalised", () => {
  for (const [input, shortcode, canonicalUrl] of CASES) {
    expect(parseInstagramUrl(input)).toEqual({
      shortcode,
      canonicalUrl,
      kind: canonicalUrl.includes("/reel/") ? "reel" : canonicalUrl.includes("/tv/") ? "tv" : "p",
    });
    expect(canonicalInstagramUrl(input)).toBe(canonicalUrl);
  }
});

test("Instagram parsing rejects foreign hosts, private addresses and bad shortcodes", () => {
  const bad = [
    "https://evil.example/reel/ABCDE12345/",
    "https://instagram.com.evil.example/p/ABCDE12345/",
    "https://www.instagram.com@evil.example/p/ABCDE12345/",
    "http://127.0.0.1/reel/ABCDE12345/",
    "http://localhost/p/ABCDE12345/",
    "https://www.instagram.com:444/p/ABCDE12345/",
    "https://www.instagram.com/p/shor/",
    "not a url",
    "",
  ];
  for (const value of bad) expect(parseInstagramUrl(value)).toBeNull();
  expect(isPrivateOrLocalHost("127.0.0.1")).toBe(true);
  expect(isPrivateOrLocalHost("10.0.0.2")).toBe(true);
  expect(isPrivateOrLocalHost("192.168.1.1")).toBe(true);
  expect(isPrivateOrLocalHost("8.8.8.8")).toBe(false);
});

test("Instagram media URLs stay on HTTPS CDN hosts", () => {
  expect(isAllowedInstagramMediaUrl("https://scontent.cdninstagram.com/v/image.jpg")).toBe(true);
  expect(isAllowedInstagramMediaUrl("https://scontent.xx.fbcdn.net/video.mp4")).toBe(true);
  expect(isAllowedInstagramMediaUrl("http://scontent.cdninstagram.com/v/image.jpg")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://fbcdn.net.evil.example/video.mp4")).toBe(false);
  expect(isAllowedInstagramMediaUrl("https://127.0.0.1/video.mp4")).toBe(false);
});

test("source labels are YouTube Link and Instagram Link in every locale", () => {
  for (const locale of ["tr", "en", "az"] as const) {
    expect(MESSAGES[locale].externalSearch.youtubeLink).toBe("YouTube Link");
    expect(MESSAGES[locale].externalSearch.instagramLink).toBe("Instagram Link");
  }
  expect(DEFAULT_SEARCH_SOURCES.instagramLink).toBe(false);
});

test("Instagram stream targets use canonical URLs and reject foreign hosts", () => {
  const target = readStreamTarget(new URLSearchParams({
    instagramUrl: "https://www.instagram.com/reel/ABCDE12345/?igsh=tracking",
    format: "aac",
  }));
  expect(target).toEqual({
    ok: true,
    value: {
      cacheKey: "aac:ig:ABCDE12345",
      target: "https://www.instagram.com/reel/ABCDE12345/",
      format: "aac",
      title: "",
      artist: "",
      expectedDuration: 0,
      query: "",
      source: "instagram",
    },
  });
  expect(readStreamTarget(new URLSearchParams({
    instagramUrl: "https://evil.example/reel/ABCDE12345/",
  }))).toMatchObject({ ok: false, status: 400 });
});